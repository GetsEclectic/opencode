export * as AntigravityProvider from "./provider.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import { Model } from "../../../model.js"
import { Provider } from "../../../provider.js"
import { AntigravityCatalog } from "./antigravity/catalog.js"

export const ID = AntigravityCatalog.ID
export const PACKAGE = "@opencode/antigravity"

/**
 * The model list is kept between starts, so opencode can list the models
 * without running the CLI.
 */
const CatalogModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  family: Schema.String,
  variants: Schema.Array(Schema.Struct({ id: Schema.String, slug: Schema.String, name: Schema.String })),
  contextWindow: Schema.optionalKey(Schema.Number),
})
type CatalogModel = typeof CatalogModel.Type
const Catalog = Schema.Struct({ models: Schema.Array(CatalogModel) })
type Catalog = typeof Catalog.Type
const CATALOG_KEY = "models"

// Until the CLI reports a model's context window in a usage update, borrow limits from the
// provider catalog that defines the same model ID.
const LIMIT_SOURCES: Partial<Record<string, readonly Provider.ID[]>> = {
  gemini: [Provider.ID.google, Provider.ID.opencode],
  claude: [Provider.ID.anthropic, Provider.ID.opencode],
  gpt: [Provider.ID.openai, Provider.ID.opencode],
}

/**
 * The models come from the account, so a model Google adds shows up without a
 * change here. Transforms are replayed on every reload, so this one reads the
 * current list instead of capturing it.
 */
export const register = Effect.fn("AntigravityProvider.register")(function* (
  ctx: Context,
  groups: () => readonly AntigravityCatalog.Group[],
) {
  yield* ctx.provider.transform((editor) => {
    if (editor.get(ID)) return
    const reference = (group: AntigravityCatalog.Group) => {
      const modelID = Model.ID.make(group.id)
      const sources = LIMIT_SOURCES[group.family] ?? [Provider.ID.opencode]
      return sources
        .map((source) => editor.get(source)?.models.get(modelID)?.limit)
        .find((limit) => limit !== undefined)
    }
    editor.add({
      info: {
        id: ID,
        name: "Google Antigravity",
        activation: "auto",
        package: Provider.aisdk(PACKAGE),
      },
      models: groups().map((group) => AntigravityCatalog.toModel(group, reference(group))),
    })
  })
})

export const cached = Effect.fn("AntigravityProvider.cached")(function* (ctx: Context) {
  const saved = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
  return Option.getOrElse(saved, (): Catalog => ({ models: [] })).models
})

export const remember = Effect.fn("AntigravityProvider.remember")(function* (
  ctx: Context,
  groups: readonly AntigravityCatalog.Group[],
) {
  const catalog: Catalog = {
    models: groups.map((group) => ({
      id: group.id,
      name: group.name,
      family: group.family,
      variants: group.variants.map((variant) => ({
        id: variant.id,
        slug: variant.slug,
        name: variant.name,
      })),
      ...(group.contextWindow === undefined ? {} : { contextWindow: group.contextWindow }),
    })),
  }
  yield* ctx.storage.set(CATALOG_KEY, catalog)
})

export const groups = (models: readonly CatalogModel[]): AntigravityCatalog.Group[] =>
  models.map((model) => ({
    id: model.id,
    name: model.name,
    family: model.family,
    variants: model.variants.map((variant) => ({
      id: variant.id,
      slug: variant.slug,
      name: variant.name,
    })),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
  }))
