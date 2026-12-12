import { ServerHandoff } from "@opencode/core/codemode/handoff-signal"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Duration, Effect, Exit, Semaphore } from "effect"

/** Code Mode script saving takes part of the client's request budget, leaving the daemon one second. */
const PTY_TIMEOUT = Duration.seconds(1)

/**
 * The persistent PTY handoff endpoint's work: mark a Code Mode handoff in flight whether or not a daemon exists, run
 * the Code Mode hook, prepare the daemon's ticket, and answer. Concurrent requests share one run so a client retry does
 * not prepare a second ticket or save the scripts twice.
 */
export const makePersistentPtyHandoff = Effect.fn("PersistentPtyHandoff.make")(function* (input: {
  readonly pty: Pick<PersistentPty.Interface, "handoff">
  readonly handoff: ServerHandoff.Interface
  /**
   * Runs before the daemon ticket is prepared and even when there is no daemon, so Code Mode can save its scripts.
   * Returns whether it had scripts to save, which leaves the Code Mode save part of the client's request budget.
   */
  readonly prepare?: () => Effect.Effect<unknown>
  /**
   * Runs when the handoff fails, is shut down, or lapses unused after `prepare` may have saved scripts, cancelling those
   * runs since no next server is coming. Defaults to Code Mode's saved-script discard.
   */
  readonly discard?: () => Effect.Effect<void>
  /**
   * The daemon handoff's share of the client's request budget. Defaults to 1s when `prepare` reports scripts to save,
   * and to no cap otherwise so a slower restart with only terminals behaves as before. `null` disables the cap.
   */
  readonly timeout?: Duration.Input | null
  /**
   * How long a successful handoff stays in flight. Once it lapses with this server still running, no next server took
   * the saved scripts over, so they are cancelled and their parked jobs released. Defaults to `ServerHandoff.TTL`.
   */
  readonly ttl?: Duration.Input
}) {
  const ttl = input.ttl ?? ServerHandoff.TTL
  let invalidate: Effect.Effect<void> | undefined
  // Each handoff attempt, and each reset, takes a new generation. A reset for an attempt that is no longer current (a
  // stale expiry, or a failure after a shutdown already reset it) does nothing, so it can't end a newer handoff.
  let generation = 0
  // Held while an attempt saves its scripts and while a reset runs, so a reset never runs between a save that is still
  // writing a snapshot and that save registering it: it waits for the save, then discards what the save registered.
  const lock = Semaphore.makeUnsafe(1)
  // A failed or abandoned handoff leaves no signal and no saved scripts behind, so a retry starts from nothing.
  const clear = Effect.gen(function* () {
    generation += 1
    // Clear the signal before cancelling saved scripts: a run released by that cancel settles as failed work
    // instead of treating the handoff as one the next server will take over.
    yield* Effect.sync(() => input.handoff.clear())
    yield* Effect.ignoreCause((input.discard ?? (() => CodeModeTool.discardSaved))())
    yield* Effect.suspend(() => invalidate ?? Effect.void)
  })
  const reset = Effect.uninterruptible(lock.withPermit(clear))
  // Resets only while `attempt` is still the current handoff.
  const resetAttempt = (attempt: number) =>
    Effect.uninterruptible(lock.withPermit(Effect.suspend(() => (attempt === generation ? clear : Effect.void))))
  const run = Effect.suspend(() => {
    // This attempt's generation, once it began.
    let attempt: number | undefined
    return Effect.gen(function* () {
      const preparedScripts = yield* lock.withPermit(
        Effect.gen(function* () {
          // Whatever the PTY state, this server is handing its Code Mode scripts to the next one.
          attempt = generation += 1
          yield* Effect.sync(() => input.handoff.begin())
          return yield* (input.prepare ?? (() => CodeModeTool.suspendAll))()
        }),
      )
      // Saving Code Mode scripts is what makes the client's budget tight; without that work the daemon may take as
      // long as it did before this signal existed.
      const timeout = input.timeout === undefined ? (preparedScripts === true ? PTY_TIMEOUT : null) : input.timeout
      const prepared = input.pty.handoff()
      const withinBudget =
        timeout === null
          ? prepared
          : prepared.pipe(
              Effect.timeoutOrElse({
                duration: timeout,
                orElse: () =>
                  Effect.fail(
                    new PersistentPty.UnavailableError({ message: "process daemon handoff preparation timed out" }),
                  ),
              }),
            )
      const handoff = yield* withinBudget
      // A shutdown while this attempt ran already discarded what it saved; the client fell back, so there is nothing
      // left to hand over.
      if (attempt !== generation)
        return yield* new PersistentPty.UnavailableError({ message: "process daemon handoff was reset" })
      // The signal and the daemon's ticket lapse together. If this server is still running then, no next server took
      // the saved scripts over: cancel them and release their parked jobs rather than leaving them parked for good.
      const current = attempt
      yield* Effect.forkDetach(Effect.sleep(ttl).pipe(Effect.andThen(resetAttempt(current))))
      return { handoff }
    }).pipe(
      // A failed or abandoned handoff must not leave scripts thinking the next server will take them.
      Effect.onExit((exit) => (Exit.isFailure(exit) && attempt !== undefined ? resetAttempt(attempt) : Effect.void)),
    )
  })
  const [handoff, invalidated] = yield* Effect.cachedInvalidateWithTTL(run, ttl)
  invalidate = invalidated
  return {
    handoff,
    /** The client's fallback after a failed handoff: no ticket, no signal, and a later request starts over. */
    shutdown: reset,
  }
})
