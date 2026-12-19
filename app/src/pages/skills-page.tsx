import { useCallback, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Puzzle, RefreshCw, Toolbox } from "lucide-react";
import { getProviderDisplayName } from "@shared/provider-catalog";
import {
  compareCatalogPlugins,
  compareCatalogSkills,
  type CatalogPlugin,
  type CatalogScope,
  type CatalogSkill,
  type ProviderSkillCatalog,
  type SkillCatalogResponse,
} from "@shared/skill-catalog";
import type { ProviderKind } from "@shared/types";
import { EmptyState } from "../components/empty-state";
import { PageShell } from "@/components/ui/page-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible } from "@/components/ui/collapsible";
import { ProviderLogo } from "@/components/ui/provider-logo";
import { Spinner } from "@/components/ui/spinner";
import { Tabs } from "@/components/ui/tabs";
import { useProjectContext } from "../context/project-context";
import { useActiveAccount } from "@/hooks/use-active-account";
import { fetchSkillCatalog } from "@/lib/api";

const ALL = "all";

const SCOPE_LABELS: Record<Exclude<CatalogScope, "plugin">, string> = {
  project: "Project",
  user: "Global",
  admin: "Admin",
  system: "Built in",
  unknown: "Other",
};
const SCOPE_ORDER: Array<Exclude<CatalogScope, "plugin">> = [
  "project",
  "user",
  "admin",
  "system",
  "unknown",
];

function skillCatalogQueryKey(projectId: string, accountId: string | undefined) {
  return ["skill-catalog", projectId, accountId ?? null] as const;
}

function useSkillCatalog(projectId: string) {
  const { accountIdParam } = useActiveAccount();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: skillCatalogQueryKey(projectId, accountIdParam),
    queryFn: () => fetchSkillCatalog(projectId, accountIdParam),
    staleTime: 60_000,
    enabled: !!projectId,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      const fresh = await fetchSkillCatalog(projectId, accountIdParam, true);
      queryClient.setQueryData<SkillCatalogResponse>(
        skillCatalogQueryKey(projectId, accountIdParam),
        fresh,
      );
    } catch (err) {
      // Keep showing the last good catalog; say the refresh didn't land.
      setRefreshError(err instanceof Error ? err.message : "Refresh failed");
    } finally {
      setRefreshing(false);
    }
  }, [projectId, accountIdParam, queryClient]);
  return { ...query, refresh, refreshing, refreshError };
}

/** Two lines by default; tap to read the rest (no hover on touch). */
function Description({ text }: { text?: string }) {
  const [expanded, setExpanded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const measure = useCallback((el: HTMLParagraphElement | null) => {
    if (el) setTruncated(el.scrollHeight > el.clientHeight + 1);
  }, []);
  if (!text) return null;
  return (
    <div className="mt-1">
      <p
        ref={expanded ? undefined : measure}
        className={`text-[0.6875rem] leading-relaxed text-muted ${expanded ? "" : "line-clamp-2"}`}
      >
        {text}
      </p>
      {(truncated || expanded) && (
        <Button
          variant="ghost"
          size="sm"
          className="-ml-1.5 mt-0.5 !px-1.5 !py-0 text-[0.625rem] !text-accent hover:!bg-transparent"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "Show less" : "Show more"}
        </Button>
      )}
    </div>
  );
}

/**
 * One card per skill. A skill installed for several providers (same name,
 * scope and description) shows once with every provider's logo and
 * invocation; the same provider reporting it from several folders shows as
 * one card with a copy count.
 */
interface SkillEntry {
  skill: CatalogSkill;
  variants: CatalogSkill[];
  copies: number;
}

function mergeSkills(skills: CatalogSkill[]): SkillEntry[] {
  const byKey = new Map<string, SkillEntry>();
  const entries: SkillEntry[] = [];
  for (const skill of skills) {
    const key = `${skill.kind}\u0000${skill.scope}\u0000${skill.name}\u0000${skill.description ?? ""}`;
    const existing = byKey.get(key);
    if (existing) {
      if (existing.variants.some((v) => v.provider === skill.provider)) existing.copies++;
      else existing.variants.push(skill);
      continue;
    }
    const entry = { skill, variants: [skill], copies: 1 };
    byKey.set(key, entry);
    entries.push(entry);
  }
  return entries;
}

function SkillCard({ entry, showProvider }: { entry: SkillEntry; showProvider: boolean }) {
  const { skill, variants, copies } = entry;
  const disabled = variants.every((v) => v.enabled === false);
  const invocations = [...new Set(variants.map((v) => v.invocation).filter(Boolean))];
  return (
    <div
      className={`flex min-w-0 flex-col rounded-lg border border-border bg-surface px-3.5 py-2.5 ${disabled ? "opacity-60" : ""}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        {showProvider && (
          <span className="flex shrink-0 items-center gap-1">
            {variants.map((v) => (
              <ProviderLogo key={v.provider} provider={v.provider} className="h-3.5 w-3.5" />
            ))}
          </span>
        )}
        <span className="truncate text-[0.8125rem] font-medium text-text-bright">
          {skill.displayName ?? skill.name}
        </span>
        {skill.kind === "command" && (
          <Badge size="xs" variant="default">
            command
          </Badge>
        )}
        {copies > 1 && (
          <Badge size="xs" variant="default" title="Installed in more than one folder">
            {copies} copies
          </Badge>
        )}
        {disabled && (
          <Badge size="xs" variant="warning">
            off
          </Badge>
        )}
      </div>
      <Description text={skill.description} />
      {invocations.length > 0 && (
        <div className="mt-auto flex flex-wrap gap-1.5 pt-2">
          {invocations.map((invocation) => (
            <code
              key={invocation}
              className="rounded bg-surface-hover px-1.5 py-0.5 font-mono text-[0.6875rem] text-text"
            >
              {invocation}
            </code>
          ))}
        </div>
      )}
    </div>
  );
}

function SkillGrid({ skills, showProvider }: { skills: CatalogSkill[]; showProvider: boolean }) {
  const entries = useMemo(() => mergeSkills(skills), [skills]);
  return (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      {entries.map((entry) => (
        <SkillCard
          key={`${entry.skill.provider}:${entry.skill.kind}:${entry.skill.name}:${entry.skill.path ?? ""}`}
          entry={entry}
          showProvider={showProvider}
        />
      ))}
    </div>
  );
}

function PluginRow({
  plugin,
  skills,
  showProvider,
}: {
  plugin: CatalogPlugin;
  skills: CatalogSkill[];
  showProvider: boolean;
}) {
  const disabled = plugin.enabled === false;
  const meta = [plugin.version && `v${plugin.version}`, plugin.marketplace]
    .filter(Boolean)
    .join(" · ");
  const header = (
    <>
      {skills.length > 0 ? (
        <ChevronRight
          size={14}
          className="shrink-0 text-muted transition-transform group-data-[panel-open]:rotate-90"
        />
      ) : (
        <span className="w-3.5 shrink-0" />
      )}
      {showProvider ? (
        <ProviderLogo provider={plugin.provider} className="h-3.5 w-3.5 shrink-0" />
      ) : (
        <Puzzle size={14} className="shrink-0 text-muted" />
      )}
      <span className="min-w-0 flex-1 text-left">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[0.8125rem] font-medium text-text-bright">
            {plugin.displayName ?? plugin.name}
          </span>
          {meta && <span className="truncate text-[0.6875rem] text-muted">{meta}</span>}
        </span>
        {plugin.description && (
          <span className="mt-0.5 block truncate text-[0.6875rem] text-muted">
            {plugin.description}
          </span>
        )}
      </span>
      {plugin.builtin && (
        <Badge size="xs" variant="default">
          built in
        </Badge>
      )}
      {disabled ? (
        <Badge size="xs" variant="warning" title={plugin.disabledReason}>
          off
        </Badge>
      ) : null}
      {plugin.itemCount > 0 && (
        <span className="shrink-0 text-[0.6875rem] tabular-nums text-muted">
          {plugin.itemCount === 1 ? "1 item" : `${plugin.itemCount} items`}
        </span>
      )}
    </>
  );

  const rowClass = `flex w-full items-center gap-2.5 px-3.5 py-2.5 ${disabled ? "opacity-60" : ""}`;
  if (skills.length === 0) {
    return <div className={rowClass}>{header}</div>;
  }
  return (
    <Collapsible.Root>
      <Collapsible.Trigger className={`group ${rowClass} hover:bg-surface-hover`}>
        {header}
      </Collapsible.Trigger>
      <Collapsible.Content>
        <div className="px-3.5 pb-3 pt-1">
          <SkillGrid skills={skills} showProvider={false} />
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

function SectionHeading({ children, count }: { children: string; count: number }) {
  return (
    <h2 className="mb-2.5 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
      {children}
      <span className="tabular-nums normal-case tracking-normal">{count}</span>
    </h2>
  );
}

function CatalogNotes({ catalogs }: { catalogs: ProviderSkillCatalog[] }) {
  const notes = catalogs.filter((c) => c.error || c.warning || c.source === "filesystem");
  if (notes.length === 0) return null;
  return (
    <div className="space-y-1">
      {notes.map((c) => (
        <p key={c.provider} className="text-[0.6875rem] text-muted">
          <span className="font-medium text-text">{getProviderDisplayName(c.provider)}:</span>{" "}
          {c.error
            ? `couldn't ask the provider (${c.error}); showing skill folders found on disk.`
            : c.source === "filesystem"
              ? "skill folders found on disk; enabled state and plugins aren't reported."
              : `${c.warning}.`}
        </p>
      ))}
    </div>
  );
}

function CatalogView({ catalogs }: { catalogs: ProviderSkillCatalog[] }) {
  const showProvider = catalogs.length > 1;
  const { plugins, pluginSkills, scopeGroups, total } = useMemo(() => {
    const skills = catalogs.flatMap((c) => c.skills).sort(compareCatalogSkills);
    const plugins = catalogs.flatMap((c) => c.plugins).sort(compareCatalogPlugins);
    const pluginSkills = new Map<string, CatalogSkill[]>();
    const loose: CatalogSkill[] = [];
    const pluginKeys = new Set(plugins.map((p) => `${p.provider}\u0000${p.id}`));
    for (const skill of skills) {
      const key = skill.pluginId ? `${skill.provider}\u0000${skill.pluginId}` : null;
      if (key && pluginKeys.has(key)) {
        const list = pluginSkills.get(key) ?? [];
        list.push(skill);
        pluginSkills.set(key, list);
      } else {
        loose.push(skill);
      }
    }
    const scopeGroups = SCOPE_ORDER.map((scope) => ({
      scope,
      // A plugin skill whose plugin wasn't listed stays visible under Other.
      skills: loose.filter((s) => (s.scope === "plugin" ? "unknown" : s.scope) === scope),
    })).filter((g) => g.skills.length > 0);
    return { plugins, pluginSkills, scopeGroups, total: skills.length + plugins.length };
  }, [catalogs]);

  if (total === 0) {
    return (
      <EmptyState
        icon={<Toolbox size={24} strokeWidth={1.5} />}
        title="No skills or plugins"
        description="Install skills or plugins with your provider and they show up here"
      />
    );
  }

  return (
    <div className="space-y-6">
      {scopeGroups.map((group) => (
        <section key={group.scope}>
          <SectionHeading count={mergeSkills(group.skills).length}>
            {SCOPE_LABELS[group.scope]}
          </SectionHeading>
          <SkillGrid skills={group.skills} showProvider={showProvider} />
        </section>
      ))}
      {plugins.length > 0 && (
        <section>
          <SectionHeading count={plugins.length}>Plugins</SectionHeading>
          <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface">
            {plugins.map((plugin) => (
              <PluginRow
                key={`${plugin.provider}:${plugin.id}`}
                plugin={plugin}
                skills={pluginSkills.get(`${plugin.provider}\u0000${plugin.id}`) ?? []}
                showProvider={showProvider}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function SkillsPage() {
  const { artifacts } = useProjectContext();
  const { data, isPending, error, refresh, refreshing, refreshError } = useSkillCatalog(
    artifacts.projectId,
  );
  const [tab, setTab] = useState<string>(ALL);

  const catalogs = useMemo(() => data?.providers ?? [], [data]);
  const visible = useMemo(
    () => (tab === ALL ? catalogs : catalogs.filter((c) => c.provider === tab)),
    [catalogs, tab],
  );

  const toolbar = (
    <div className="flex flex-wrap items-center gap-2">
      {catalogs.length > 1 && (
        <Tabs.Root value={tab} onValueChange={setTab}>
          <Tabs.List>
            <Tabs.Tab value={ALL}>All</Tabs.Tab>
            {catalogs.map((c) => (
              <Tabs.Tab key={c.provider} value={c.provider}>
                <span className="flex items-center gap-1.5">
                  <ProviderLogo provider={c.provider as ProviderKind} className="h-3 w-3" />
                  {getProviderDisplayName(c.provider)}
                </span>
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </Tabs.Root>
      )}
      <div className="ml-auto flex items-center gap-2">
        {refreshError && (
          <span className="text-[0.6875rem] text-error">Couldn't refresh: {refreshError}</span>
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void refresh()}
          disabled={refreshing || isPending}
          title="Ask the providers again"
        >
          <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} />
          Refresh
        </Button>
      </div>
    </div>
  );

  return (
    <PageShell maxWidth="wide" toolbar={toolbar}>
      {isPending ? (
        <div className="flex justify-center py-24">
          <Spinner />
        </div>
      ) : error ? (
        <EmptyState
          icon={<Toolbox size={24} strokeWidth={1.5} />}
          title="Couldn't load skills"
          description={error instanceof Error ? error.message : "Something went wrong"}
        />
      ) : (
        <div className="space-y-6">
          <CatalogNotes catalogs={visible} />
          <CatalogView catalogs={visible} />
        </div>
      )}
    </PageShell>
  );
}
