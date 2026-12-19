/**
 * Skills & Plugins catalog — the provider-neutral shape the Project → Skills
 * page renders, shared with the UI as `@shared/skill-catalog`.
 *
 * Each provider reports what it has installed for one Project and one Account
 * login: skills (with where they come from and how to invoke them) and plugins
 * (bundles that can carry skills, commands and MCP servers). Drivers produce
 * it (`listSkillCatalog` in the provider registry); providers without a driver
 * hook fall back to the filesystem scan in `skills.ts`.
 *
 * Filesystem-free so the UI can import the pure helpers below.
 */

import type { ProviderKind } from "#core/types.js";

/**
 * Where a skill is installed. `plugin` = shipped inside a plugin (see
 * `pluginId`); `system` = bundled with the provider; `admin` = placed by an
 * administrator (Codex). Unknown is not the same as disabled.
 */
export type CatalogScope = "project" | "user" | "system" | "admin" | "plugin" | "unknown";

export type CatalogItemKind = "skill" | "command";

export interface CatalogSkill {
  provider: ProviderKind;
  kind: CatalogItemKind;
  /** Name as the provider invokes it (plugin items are namespaced, e.g. `cloudflare:wrangler`). */
  name: string;
  displayName?: string;
  description?: string;
  scope: CatalogScope;
  /** Plugin that ships this skill (`CatalogPlugin.id`). */
  pluginId?: string;
  /** SKILL.md / command file path, when known. */
  path?: string;
  /** Absent = the provider didn't say (not the same as disabled). */
  enabled?: boolean;
  /** What to type to invoke it, e.g. `/name` or `$name`; absent = picked automatically only. */
  invocation?: string;
}

export interface CatalogPlugin {
  provider: ProviderKind;
  /** Provider-native id, e.g. `cloudflare@cloudflare`. */
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  version?: string;
  /** Marketplace it was installed from. */
  marketplace?: string;
  /** `user`, `project`, `local`, … as the provider reports it. */
  scope?: string;
  enabled?: boolean;
  /** Ships with the provider itself rather than installed by the user. */
  builtin?: boolean;
  /** Why the provider reports it unavailable, when it does. */
  disabledReason?: string;
  /** Number of skills and commands it contributes to this catalog. */
  itemCount: number;
}

export interface ProviderSkillCatalog {
  provider: ProviderKind;
  /**
   * `provider` = the provider itself answered; `filesystem` = Relay scanned
   * skill folders (no richer source, or the provider query failed — see
   * `error`). Filesystem results can't say whether a skill is enabled.
   */
  source: "provider" | "filesystem";
  /** Set when the provider query failed and the filesystem scan stood in. */
  error?: string;
  /** Part of the provider's answer is missing (e.g. plugins couldn't be listed). */
  warning?: string;
  skills: CatalogSkill[];
  plugins: CatalogPlugin[];
}

export interface SkillCatalogResponse {
  providers: ProviderSkillCatalog[];
  /** When this catalog was read (it is cached briefly on the server). */
  fetchedAt: number;
}

/** `/name`, `$name`, or undefined when the provider has no typed invocation. */
export function catalogInvocation(prefix: "/" | "$" | undefined, name: string): string | undefined {
  return prefix ? `${prefix}${name}` : undefined;
}

const SCOPE_ORDER: Record<CatalogScope, number> = {
  project: 0,
  user: 1,
  plugin: 2,
  admin: 3,
  system: 4,
  unknown: 5,
};

/** Project first, then user, plugin, admin, system; by name within a scope. */
export function compareCatalogSkills(a: CatalogSkill, b: CatalogSkill): number {
  return SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || a.name.localeCompare(b.name);
}

/** User-installed before built-in, enabled before disabled, then by name. */
export function compareCatalogPlugins(a: CatalogPlugin, b: CatalogPlugin): number {
  return (
    Number(!!a.builtin) - Number(!!b.builtin) ||
    Number(a.enabled === false) - Number(b.enabled === false) ||
    (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name)
  );
}

/** Map a provider's scope word onto Relay's (`repo` → `project`, …). */
export function normalizeCatalogScope(scope: string | undefined): CatalogScope {
  switch (scope) {
    case "project":
    case "repo":
    case "local":
      return "project";
    case "user":
      return "user";
    case "system":
      return "system";
    case "admin":
      return "admin";
    case "plugin":
      return "plugin";
    default:
      return "unknown";
  }
}
