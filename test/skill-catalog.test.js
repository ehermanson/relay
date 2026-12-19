import "./test-env.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeCodexSkillCatalog } from "../dist/server/core/providers/codex-app-server.js";
import { buildClaudePluginCatalog } from "../dist/server/core/providers/claude-plugins.js";
import { normalizeCodexSkillsSnapshot } from "../dist/server/core/providers/codex-app-server.js";
import { discoverSkills } from "../dist/server/core/skills.js";
import { compareCatalogPlugins, normalizeCatalogScope } from "../dist/server/core/skill-catalog.js";

describe("normalizeCodexSkillCatalog", () => {
  it("maps skills/list and plugin/installed into the shared shape", () => {
    const skills = {
      data: [
        { cwd: "/other", skills: [{ name: "wrong", scope: "repo" }] },
        {
          cwd: "/repo",
          skills: [
            {
              name: "deploy",
              description: "Ship it",
              scope: "repo",
              path: "/repo/s",
              enabled: true,
            },
            { name: "notes", scope: "user", enabled: false },
            { name: "gh:review", scope: "user", pluginId: "gh@openai", enabled: true },
            { name: "imagegen", scope: "system" },
            { scope: "user" },
          ],
        },
      ],
    };
    const plugins = {
      marketplaces: [
        {
          name: "openai",
          plugins: [
            {
              id: "gh@openai",
              name: "gh",
              localVersion: "1.2.0",
              installed: true,
              enabled: true,
              interface: { displayName: "GitHub", shortDescription: "PR tools" },
            },
            { id: "gone@openai", name: "gone", installed: false },
            {
              id: "off@openai",
              name: "off",
              installed: true,
              enabled: false,
              disabledReason: "policy",
            },
          ],
        },
      ],
    };
    const catalog = normalizeCodexSkillCatalog(skills, plugins, "/repo");
    assert.equal(catalog.provider, "codex");
    assert.equal(catalog.source, "provider");
    assert.deepEqual(
      catalog.skills.map((s) => [s.name, s.scope, s.invocation, s.enabled]),
      [
        ["deploy", "project", "$deploy", true],
        ["notes", "user", "$notes", false],
        ["gh:review", "plugin", "$gh:review", true],
        ["imagegen", "system", "$imagegen", undefined],
      ],
    );
    assert.equal(catalog.skills[2].pluginId, "gh@openai");
    assert.deepEqual(
      catalog.plugins.map((p) => [p.id, p.displayName, p.version, p.marketplace, p.itemCount]),
      [
        ["gh@openai", "GitHub", "1.2.0", "openai", 1],
        ["off@openai", undefined, undefined, "openai", 0],
      ],
    );
    assert.equal(catalog.plugins[1].disabledReason, "policy");
  });

  it("reads the only bucket when Codex reports a normalized cwd", () => {
    const result = { data: [{ cwd: "/private/repo", skills: [{ name: "x", scope: "repo" }] }] };
    assert.deepEqual(
      normalizeCodexSkillCatalog(result, null, "/repo").skills.map((s) => s.name),
      ["x"],
    );
    assert.deepEqual(
      normalizeCodexSkillsSnapshot(result, "/repo").map((s) => s.name),
      ["x"],
    );
  });

  it("never borrows another cwd's bucket when several come back", () => {
    const result = {
      data: [
        { cwd: "/a", skills: [{ name: "a" }] },
        { cwd: "/b", skills: [{ name: "b" }] },
      ],
    };
    assert.deepEqual(normalizeCodexSkillCatalog(result, null, "/c").skills, []);
    assert.deepEqual(normalizeCodexSkillsSnapshot(result, "/c"), []);
  });

  it("throws on an unrecognized skills/list payload instead of reporting none", () => {
    assert.throws(() => normalizeCodexSkillCatalog({ nope: true }, null, "/repo"));
    assert.equal(normalizeCodexSkillsSnapshot({ nope: true }, "/repo"), undefined);
  });

  it("tolerates a missing plugin list", () => {
    const catalog = normalizeCodexSkillCatalog({ data: [] }, undefined, "/repo");
    assert.deepEqual(catalog.skills, []);
    assert.deepEqual(catalog.plugins, []);
  });
});

describe("buildClaudePluginCatalog", () => {
  it("reads plugin folders and namespaces their skills and commands", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-claude-plugin-"));
    try {
      const plugin = join(root, "tools");
      mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
      writeFileSync(
        join(plugin, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "tools", description: "Handy tools" }),
      );
      mkdirSync(join(plugin, "skills", "lint"), { recursive: true });
      writeFileSync(
        join(plugin, "skills", "lint", "SKILL.md"),
        "---\nname: lint\ndescription: Lint the code\n---\nbody\n",
      );
      mkdirSync(join(plugin, "commands"), { recursive: true });
      writeFileSync(join(plugin, "commands", "fmt.md"), "---\ndescription: Format\n---\nbody\n");

      const { plugins, skills } = buildClaudePluginCatalog([
        {
          id: "tools@market",
          version: "2.0.0",
          scope: "user",
          enabled: false,
          projectEnabled: true,
          installPath: plugin,
        },
        { id: "core@builtin", version: "unknown", enabled: true },
        { id: "" },
      ]);

      assert.deepEqual(
        plugins.map((p) => [
          p.id,
          p.name,
          p.version,
          p.marketplace,
          p.enabled,
          p.builtin,
          p.itemCount,
        ]),
        [
          ["tools@market", "tools", "2.0.0", "market", true, undefined, 2],
          ["core@builtin", "core", undefined, "builtin", true, true, 0],
        ],
      );
      assert.equal(plugins[0].description, "Handy tools");
      assert.deepEqual(
        skills.map((s) => [s.kind, s.name, s.invocation, s.scope, s.pluginId]).sort(),
        [
          ["command", "tools:fmt", "/tools:fmt", "plugin", "tools@market"],
          ["skill", "tools:lint", "/tools:lint", "plugin", "tools@market"],
        ],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("discoverSkills providers filter", () => {
  it("doesn't let another provider's folder shadow a same-named skill", () => {
    const project = mkdtempSync(join(tmpdir(), "relay-skill-filter-"));
    try {
      const write = (dir, description) => {
        mkdirSync(join(project, dir, "skills", "deploy"), { recursive: true });
        writeFileSync(
          join(project, dir, "skills", "deploy", "SKILL.md"),
          `---\nname: deploy\ndescription: ${description}\n---\n`,
        );
      };
      write(".claude", "Claude deploy");
      write(".agents", "Shared deploy");
      const codex = discoverSkills(project, {
        claudeDir: null,
        codexDir: null,
        providers: ["codex"],
      }).find((s) => s.name === "deploy");
      assert.equal(codex?.description, "Shared deploy");
      assert.deepEqual(codex?.providers, ["codex"]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("skill-catalog helpers", () => {
  it("maps provider scope words", () => {
    assert.equal(normalizeCatalogScope("repo"), "project");
    assert.equal(normalizeCatalogScope("local"), "project");
    assert.equal(normalizeCatalogScope("user"), "user");
    assert.equal(normalizeCatalogScope("weird"), "unknown");
    assert.equal(normalizeCatalogScope(undefined), "unknown");
  });

  it("orders user plugins before built-ins and disabled last", () => {
    const base = { provider: "claude", itemCount: 0 };
    const sorted = [
      { ...base, id: "b", name: "b", builtin: true },
      { ...base, id: "c", name: "c", enabled: false },
      { ...base, id: "a", name: "a", enabled: true },
    ].sort(compareCatalogPlugins);
    assert.deepEqual(
      sorted.map((p) => p.id),
      ["a", "c", "b"],
    );
  });
});
