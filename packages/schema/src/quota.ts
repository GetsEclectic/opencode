export * as Quota from "./quota.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

export const Status = Schema.Literals(["ok", "info", "error"])
export type Status = typeof Status.Type

export interface Window extends Schema.Schema.Type<typeof Window> {}
export const Window = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  /** Percentage of the window consumed, clamped to 0..100. */
  usedPercent: Schema.Number,
  /** Human-readable remaining summary such as "94% left" or "$18.40 left of $20". */
  remainingText: optional(Schema.String),
  /** Extra context such as spend or scope. */
  detailText: optional(Schema.String),
  /** Epoch milliseconds when this window resets. */
  resetsAt: optional(Schema.Number),
  /** Length of the window in milliseconds; with `resetsAt` it tells clients how far into the window we are. */
  periodMs: optional(Schema.Number),
  /** True when the window is currently exhausted or rate-limited. */
  limited: Schema.Boolean,
}).annotate({ identifier: "Quota.Window" })

export interface Group extends Schema.Schema.Type<typeof Group> {}
export const Group = Schema.Struct({
  id: Schema.String,
  title: optional(Schema.String),
  plan: optional(Schema.String),
  note: optional(Schema.String),
  error: optional(Schema.String),
  windows: Schema.Array(Window),
}).annotate({ identifier: "Quota.Group" })

export interface ProviderEntry extends Schema.Schema.Type<typeof ProviderEntry> {}
export const ProviderEntry = Schema.Struct({
  providerID: Schema.String,
  name: Schema.String,
  status: Status,
  groups: Schema.Array(Group),
}).annotate({ identifier: "Quota.ProviderEntry" })

export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}
export const Snapshot = Schema.Struct({
  fetchedAt: Schema.Number,
  providers: Schema.Array(ProviderEntry),
}).annotate({ identifier: "Quota.Snapshot" })

/**
 * The provider quota plugin's RPC. Clients call `get` to read live quota utilization and reset windows across every
 * connected provider in the active Location. Pass `refresh: true` to bypass the short server cache.
 */
export const Definition = Rpc.define({
  id: "opencode.quota",
  methods: {
    get: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ refresh: optional(Schema.Boolean) })),
      output: Schema.toStandardSchemaV1(Snapshot),
    },
  },
  events: {
    updated: {
      schema: Schema.toStandardSchemaV1(Snapshot),
    },
  },
})
