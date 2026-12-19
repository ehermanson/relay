/**
 * Skill Discovery for Relay
 *
 * Scans well-known directories for installed skills (SKILL.md files).
 * Skills are discovered at multiple scopes: project → user → system.
 * Each scan directory is tagged with which providers can use skills found there.
 * When the same skill appears in multiple directories, providers are merged.
 * Only YAML frontmatter is read — not the full body.
 */

import { readdirSync, existsSync, statSync, openSync, readSync, closeSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import type { ProviderKind, SkillInfo } from "#core/types.js";
import { resolveAntigravityHomeDir } from "#core/providers/antigravity-cli.js";
import { resolveClaudeConfigDir } from "#core/providers/claude-cli.js";
import { resolveCodexHomeDir } from "#core/providers/codex-cli.js";

const SKILL_FILENAME = "SKILL.md";
const FRONTMATTER_FENCE = "---";
const MAX_FRONTMATTER_BYTES = 2048;

/** Internal skill entry before provider merging. */
interface RawSkill {
  name: string;
  description: string;
  source: SkillInfo["source"];
  path: string;
  providers: ProviderKind[];
}

/** Parse YAML frontmatter from a SKILL.md file (lightweight, no YAML library). */
function parseFrontmatter(content: string): { name?: string; description?: string } {
  const trimmed = content.trimStart();
  if (!trimmed.startsWith(FRONTMATTER_FENCE)) return {};

  const afterFirst = trimmed.indexOf("\n");
  if (afterFirst === -1) return {};

  const endFence = trimmed.indexOf(`\n${FRONTMATTER_FENCE}`, afterFirst);
  if (endFence === -1) return {};

  const yaml = trimmed.slice(afterFirst + 1, endFence);

  let name: string | undefined;
  let description: string | undefined;

  for (const line of yaml.split("\n")) {
    const nameMatch = line.match(/^name:\s*(.+)/);
    if (nameMatch) {
      name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
      continue;
    }

    const descMatch = line.match(/^description:\s*(.+)/);
    if (descMatch) {
      let desc = descMatch[1].trim();
      // Handle YAML multi-line (>) — just take the first line
      if (desc === ">" || desc === "|") {
        description = undefined; // will be picked up by continuation lines below
      } else {
        description = desc.replace(/^["']|["']$/g, "");
      }
      continue;
    }

    // Continuation line for multi-line description
    if (description === undefined && name !== undefined && line.match(/^\s+\S/)) {
      description = line.trim();
      continue;
    }
  }

  return { name, description };
}

/** Read a single skill directory. Returns null if SKILL.md is missing or unparseable. */
function readSkill(
  dirPath: string,
  source: SkillInfo["source"],
  providers: ProviderKind[],
): RawSkill | null {
  const skillFile = join(dirPath, SKILL_FILENAME);
  try {
    if (!existsSync(skillFile)) return null;

    // Read only the beginning — frontmatter is small
    const fd = openSync(skillFile, "r");
    const buf = Buffer.alloc(MAX_FRONTMATTER_BYTES);
    const bytesRead = readSync(fd, buf, 0, MAX_FRONTMATTER_BYTES, 0);
    closeSync(fd);
    const content = buf.toString("utf-8", 0, bytesRead);

    const { name, description } = parseFrontmatter(content);

    // Fall back to directory name if name field is missing
    const skillName = name || dirPath.split("/").pop() || "unknown";

    return {
      name: skillName,
      description: description || "",
      source,
      path: dirPath,
      providers,
    };
  } catch {
    return null;
  }
}

/** Scan a single skills directory, returning all valid skills found. */
function scanDirectory(
  dirPath: string,
  source: SkillInfo["source"],
  providers: ProviderKind[],
): RawSkill[] {
  const results: RawSkill[] = [];
  try {
    if (!existsSync(dirPath)) return results;
    const entries = readdirSync(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      // Skip hidden dirs except .system (Codex system skills)
      if (entry.name.startsWith(".") && entry.name !== ".system") continue;

      const entryPath = join(dirPath, entry.name);

      // Handle .system subdirectory (Codex system skills)
      if (entry.name === ".system") {
        results.push(...scanDirectory(entryPath, "system", providers));
        continue;
      }

      // Resolve symlinks — statSync follows them (unlike lstatSync)
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDir = statSync(entryPath).isDirectory();
        } catch {
          continue;
        }
      }

      if (!isDir) continue;

      const skill = readSkill(entryPath, source, providers);
      if (skill) results.push(skill);
    }
  } catch {
    /* directory doesn't exist or isn't readable */
  }

  return results;
}

/**
 * Skills (`<dir>/<name>/SKILL.md`) and Markdown commands (`<dir>/<name>.md`)
 * in one folder, with frontmatter name and description. Used for the skills
 * and commands a plugin ships.
 */
export function readSkillFolder(
  dirPath: string,
): Array<{ name: string; description: string; path: string }> {
  return scanDirectory(dirPath, "user", []).map(({ name, description, path }) => ({
    name,
    description,
    path,
  }));
}

export function readCommandFolder(
  dirPath: string,
): Array<{ name: string; description: string; path: string }> {
  try {
    if (!existsSync(dirPath)) return [];
    return readdirSync(dirPath, { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.startsWith(".")) return [];
      const path = join(dirPath, entry.name);
      try {
        const fd = openSync(path, "r");
        const buf = Buffer.alloc(MAX_FRONTMATTER_BYTES);
        const bytesRead = readSync(fd, buf, 0, MAX_FRONTMATTER_BYTES, 0);
        closeSync(fd);
        const { description } = parseFrontmatter(buf.toString("utf-8", 0, bytesRead));
        return [{ name: entry.name.slice(0, -3), description: description ?? "", path }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/**
 * Discover all installed skills across project, user, and system scopes.
 *
 * Each scan directory is tagged with the providers that scan it at runtime:
 * - ~/.claude/skills/, <project>/.claude/skills/ → claude
 * - ~/.codex/skills/ (incl. .system/) → codex
 * - ~/.agents/skills/ → codex (and other non-Claude providers)
 * - <project>/.agents/skills/ → every provider (shared, cross-provider convention)
 * - <project>/_agents/skills/, ~/.gemini/config/skills/ → antigravity
 *
 * When the same skill name appears in multiple directories, the highest-priority
 * entry's path/source is kept, but providers are merged (union).
 *
 * @param projectDir - Optional project directory for project-scoped skills.
 * @returns Deduplicated list of skills with merged provider information.
 */
export function discoverSkills(
  projectDir?: string,
  options: {
    claudeDir?: string | null;
    codexDir?: string | null;
    /** Only folders these providers read; others never shadow their skills. */
    providers?: readonly ProviderKind[];
  } = {},
): SkillInfo[] {
  const home = homedir();
  // User-level Claude skills live in the config dir, which may not be ~/.claude;
  // `null` means the caller's account has no Claude login, so none apply.
  const claudeDir =
    options.claudeDir === null ? null : (options.claudeDir ?? resolveClaudeConfigDir());
  // Same for Codex: the account's CODEX_HOME, `null` = no Codex login.
  const codexDir = options.codexDir === null ? null : (options.codexDir ?? resolveCodexHomeDir());
  const seen = new Map<string, RawSkill>();

  // Add skills, merging providers when the same name appears in multiple directories.
  // The first occurrence wins for path/source (higher priority scanned first).
  const wanted = options.providers;
  const addSkills = (scanned: RawSkill[]) => {
    const skills = wanted
      ? scanned.flatMap((skill) => {
          const providers = skill.providers.filter((p) => wanted.includes(p));
          return providers.length ? [{ ...skill, providers }] : [];
        })
      : scanned;
    for (const skill of skills) {
      const existing = seen.get(skill.name);
      if (existing) {
        // Merge providers — add any new ones
        for (const p of skill.providers) {
          if (!existing.providers.includes(p)) {
            existing.providers.push(p);
          }
        }
      } else {
        seen.set(skill.name, { ...skill, providers: [...skill.providers] });
      }
    }
  };

  // 1. Project-level skills (highest priority)
  if (projectDir) {
    addSkills(scanDirectory(join(projectDir, ".claude", "skills"), "project", ["claude"]));
    // .agents/skills is a shared, cross-provider convention — scanned by every provider.
    addSkills(
      scanDirectory(join(projectDir, ".agents", "skills"), "project", [
        "claude",
        "codex",
        "antigravity",
      ]),
    );
    // Antigravity also reads `_agents/skills` (for tools that hide dot-folders).
    addSkills(scanDirectory(join(projectDir, "_agents", "skills"), "project", ["antigravity"]));
  }

  // 2. User-level Claude skills
  if (claudeDir) addSkills(scanDirectory(join(claudeDir, "skills"), "user", ["claude"]));

  // 3. User-level Codex skills (includes .system/ as "system" source)
  if (codexDir) addSkills(scanDirectory(join(codexDir, "skills"), "user", ["codex"]));

  // 4. Agents-level (shared — scanned by codex and other non-Claude providers)
  addSkills(scanDirectory(join(home, ".agents", "skills"), "user", ["codex"]));

  // 5. User-level Antigravity skills (`<GEMINI_HOME>/config/skills`)
  addSkills(
    scanDirectory(join(resolveAntigravityHomeDir(), "config", "skills"), "user", ["antigravity"]),
  );

  // Sort: project first, then user, then system; alphabetical within each group
  const sourceOrder = { project: 0, user: 1, system: 2 };
  return Array.from(seen.values())
    .map(
      (raw): SkillInfo => ({
        name: raw.name,
        description: raw.description,
        source: raw.source,
        path: raw.path,
        providers: raw.providers.sort(),
      }),
    )
    .sort((a, b) => {
      const sourceDiff = sourceOrder[a.source] - sourceOrder[b.source];
      if (sourceDiff !== 0) return sourceDiff;
      return a.name.localeCompare(b.name);
    });
}
