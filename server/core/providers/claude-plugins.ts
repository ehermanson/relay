/**
 * Claude's Skills & Plugins catalog for one project and one config dir.
 *
 * Skills come from the same folders Claude Code reads (project
 * `.claude/skills` and `.agents/skills`, the login's `skills/`); plugins from
 * `claude plugin list --json`, run in the project so project-scoped installs
 * count, under the login's `CLAUDE_CONFIG_DIR`. A plugin's own skills and
 * commands are read from its install folder and namespaced the way Claude
 * Code invokes them (`/plugin:name`). No Claude session is started.
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CoreConfig } from "#core/config.js";
import {
  buildClaudeSpawnEnv,
  claudeConfigDirEnvMode,
  findClaudeBinary,
  resolveClaudeConfigDir,
} from "#core/providers/claude-cli.js";
import {
  compareCatalogPlugins,
  compareCatalogSkills,
  type CatalogPlugin,
  type CatalogSkill,
  type ProviderSkillCatalog,
} from "#core/skill-catalog.js";
import { discoverSkills, readCommandFolder, readSkillFolder } from "#core/skills.js";

const PLUGIN_LIST_TIMEOUT_MS = 15_000;
const PLUGIN_LIST_MAX_BUFFER = 8 * 1024 * 1024;

/** One entry of `claude plugin list --json` (only the fields Relay reads). */
interface ClaudePluginListEntry {
  id?: unknown;
  version?: unknown;
  scope?: unknown;
  enabled?: unknown;
  projectEnabled?: unknown;
  installPath?: unknown;
}

function runPluginList(cwd: string, configDir: string): Promise<string> {
  const binary = findClaudeBinary();
  if (!binary) return Promise.reject(new Error("Claude Code is not installed"));
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      ["plugin", "list", "--json"],
      {
        cwd,
        env: buildClaudeSpawnEnv(configDir, process.env, claudeConfigDirEnvMode(configDir)),
        timeout: PLUGIN_LIST_TIMEOUT_MS,
        maxBuffer: PLUGIN_LIST_MAX_BUFFER,
        encoding: "utf8",
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

function readPluginManifest(installPath: string): { description?: string; name?: string } {
  try {
    const raw = JSON.parse(
      readFileSync(join(installPath, ".claude-plugin", "plugin.json"), "utf8"),
    );
    return {
      ...(typeof raw?.description === "string" ? { description: raw.description } : {}),
      ...(typeof raw?.name === "string" ? { name: raw.name } : {}),
    };
  } catch {
    return {};
  }
}

/** Pure mapping of `claude plugin list --json` plus each plugin's folder (exported for tests). */
export function buildClaudePluginCatalog(entries: ClaudePluginListEntry[]): {
  plugins: CatalogPlugin[];
  skills: CatalogSkill[];
} {
  const plugins: CatalogPlugin[] = [];
  const skills: CatalogSkill[] = [];
  for (const entry of entries) {
    if (typeof entry.id !== "string" || !entry.id) continue;
    const [idName, marketplace] = entry.id.split("@");
    const installPath = typeof entry.installPath === "string" ? entry.installPath : undefined;
    const manifest = installPath ? readPluginManifest(installPath) : {};
    const name = manifest.name ?? idName;
    // Enabled for this project when on for the user or turned on for the project.
    const enabled = entry.enabled === true || entry.projectEnabled === true;
    let itemCount = 0;
    if (installPath && existsSync(installPath)) {
      for (const skill of readSkillFolder(join(installPath, "skills"))) {
        itemCount++;
        skills.push({
          provider: "claude",
          kind: "skill",
          name: `${name}:${skill.name}`,
          ...(skill.description ? { description: skill.description } : {}),
          scope: "plugin",
          pluginId: entry.id,
          path: skill.path,
          enabled,
          invocation: `/${name}:${skill.name}`,
        });
      }
      for (const command of readCommandFolder(join(installPath, "commands"))) {
        itemCount++;
        skills.push({
          provider: "claude",
          kind: "command",
          name: `${name}:${command.name}`,
          ...(command.description ? { description: command.description } : {}),
          scope: "plugin",
          pluginId: entry.id,
          path: command.path,
          enabled,
          invocation: `/${name}:${command.name}`,
        });
      }
    }
    plugins.push({
      provider: "claude",
      id: entry.id,
      name,
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(typeof entry.version === "string" && entry.version !== "unknown"
        ? { version: entry.version }
        : {}),
      ...(marketplace ? { marketplace } : {}),
      ...(typeof entry.scope === "string" ? { scope: entry.scope } : {}),
      enabled,
      ...(marketplace === "builtin" ? { builtin: true } : {}),
      itemCount,
    });
  }
  return { plugins, skills };
}

/** Folder skills Claude Code reads for this project and login. */
function claudeFolderSkills(cwd: string, configDir: string): CatalogSkill[] {
  return discoverSkills(cwd, { claudeDir: configDir, codexDir: null, providers: ["claude"] }).map(
    (skill) => ({
      provider: "claude" as const,
      kind: "skill" as const,
      name: skill.name,
      ...(skill.description ? { description: skill.description } : {}),
      scope: skill.source,
      path: skill.path,
      invocation: `/${skill.name}`,
    }),
  );
}

export async function listClaudeSkillCatalog(options: {
  cwd: string;
  configDir?: string;
  logger: CoreConfig["logger"];
}): Promise<ProviderSkillCatalog> {
  const configDir = options.configDir ?? resolveClaudeConfigDir();
  const folderSkills = claudeFolderSkills(options.cwd, configDir);
  try {
    const parsed = JSON.parse(await runPluginList(options.cwd, configDir));
    const { plugins, skills } = buildClaudePluginCatalog(Array.isArray(parsed) ? parsed : []);
    return {
      provider: "claude",
      source: "provider",
      skills: [...folderSkills, ...skills].sort(compareCatalogSkills),
      plugins: plugins.sort(compareCatalogPlugins),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.logger.debug(`[ClaudePlugins] plugin list failed in ${options.cwd}: ${message}`);
    return {
      provider: "claude",
      source: "filesystem",
      error: "Couldn't list Claude plugins; showing skill folders only.",
      skills: folderSkills.sort(compareCatalogSkills),
      plugins: [],
    };
  }
}
