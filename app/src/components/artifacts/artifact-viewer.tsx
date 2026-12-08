import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  FolderInput,
  Link2,
  MoreHorizontal,
} from "lucide-react";
import { toast } from "sonner";
import {
  artifactPageUrl,
  artifactSourceUrl,
  relayArtifactLink,
  type ArtifactRef,
  type ArtifactSummary,
  type ArtifactVersionInfo,
} from "@shared/artifacts";
import { HTML_RENDER_THEME_MESSAGE, htmlRenderThemeFragment } from "@shared/html-render";
import { ArtifactKindIcon } from "@/components/artifacts/artifact-kind-icon";
import { readHtmlRenderTheme } from "@/components/chat/html-render-card";
import { MarkdownContent } from "@/components/chat/markdown-content";
import { ChatLinkChip } from "@/components/chat/chat-link-chip";
import { LINK_CHIP_CLASS } from "@/components/chat/markdown-content";
import { Button } from "@/components/ui/button";
import { Menu } from "@/components/ui/menu";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { artifactQueryOptions, artifactSourceQueryOptions } from "@/hooks/use-artifacts";
import { formatTimeAgo } from "@/lib/utils";
import { useTheme } from "@/stores/theme-store";

export interface ArtifactMoveTarget {
  id: string;
  name: string;
}

/**
 * One artifact: a version switcher, the rendered page (HTML, sandboxed like
 * `html_render`) or document (Markdown), and its actions. `version` absent
 * follows the latest.
 */
export function ArtifactViewer({
  artifact: ref,
  onBack,
  onSelectVersion,
  moveTargets = [],
  onMoveToWorkstream,
}: {
  artifact: ArtifactRef;
  onBack?: () => void;
  onSelectVersion: (version: number | undefined) => void;
  /** Workstreams a chat-scoped artifact can move into. */
  moveTargets?: ArtifactMoveTarget[];
  onMoveToWorkstream?: (artifact: ArtifactSummary, workstreamId: string) => void;
}) {
  const { data, isLoading } = useQuery(artifactQueryOptions(ref.id));
  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size={16} />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex h-full flex-col">
        <ViewerBar onBack={onBack} title="Artifact not found" />
        <p className="px-4 py-6 text-[0.8125rem] text-muted">
          This artifact was deleted, or belongs to an account this server doesn't know.
        </p>
      </div>
    );
  }
  const { artifact, versions } = data;
  const n = ref.version ?? artifact.latestVersion;
  const version = versions.find((entry) => entry.n === n) ?? versions.at(-1);
  if (!version) return null;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <ViewerBar onBack={onBack} title={artifact.title} kind={artifact.kind}>
        <VersionMenu
          versions={versions}
          current={version.n}
          latest={artifact.latestVersion}
          onSelect={(next) => onSelectVersion(next === artifact.latestVersion ? undefined : next)}
        />
        <ArtifactActions
          artifact={artifact}
          version={version.n}
          moveTargets={artifact.workstreamId ? [] : moveTargets}
          onMoveToWorkstream={onMoveToWorkstream}
        />
      </ViewerBar>
      <VersionMeta artifact={artifact} version={version} />
      <div className="min-h-0 flex-1 overflow-hidden">
        {artifact.kind === "html" ? (
          <ArtifactPageFrame
            key={`${artifact.id}@${version.n}`}
            artifact={artifact}
            n={version.n}
          />
        ) : (
          <ArtifactDocument artifactId={artifact.id} n={version.n} />
        )}
      </div>
    </div>
  );
}

function ViewerBar({
  onBack,
  title,
  kind,
  children,
}: {
  onBack?: () => void;
  title: string;
  kind?: ArtifactSummary["kind"];
  children?: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-1 border-b border-border/80 px-2 py-1.5">
      {onBack && (
        <Tooltip content="All artifacts">
          <Button
            variant="icon"
            size="icon-sm"
            className="shrink-0 max-[768px]:h-10 max-[768px]:w-10"
            onClick={onBack}
            aria-label="All artifacts"
          >
            <ArrowLeft size={14} />
          </Button>
        </Tooltip>
      )}
      <span className="flex min-w-0 flex-1 items-center gap-1.5 px-1">
        {kind && <ArtifactKindIcon kind={kind} size={13} className="shrink-0 text-accent" />}
        <span className="truncate text-[0.8125rem] font-medium text-text-bright">{title}</span>
      </span>
      {children}
    </div>
  );
}

function VersionMenu({
  versions,
  current,
  latest,
  onSelect,
}: {
  versions: ArtifactVersionInfo[];
  current: number;
  latest: number;
  onSelect: (n: number) => void;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[0.6875rem] tabular-nums text-muted transition-colors hover:bg-surface-hover hover:text-text max-[768px]:min-h-10">
        v{current}
        {current !== latest && <span className="text-warning">of {latest}</span>}
        <ChevronDown size={12} strokeWidth={2} />
      </Menu.Trigger>
      <Menu.Content side="bottom" align="end" className="max-h-80 min-w-[16rem] overflow-y-auto">
        {[...versions].reverse().map((entry) => (
          <Menu.Item key={entry.n} onClick={() => onSelect(entry.n)}>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-xs text-text">
                v{entry.n}
                {entry.n === latest ? " · latest" : ""}
                <span className="text-muted"> · {formatTimeAgo(entry.createdAt)}</span>
              </span>
              {entry.note && (
                <span className="truncate text-[0.6875rem] text-muted">{entry.note}</span>
              )}
            </span>
            {entry.n === current ? (
              <Check size={14} strokeWidth={2.5} className="shrink-0" />
            ) : null}
          </Menu.Item>
        ))}
      </Menu.Content>
    </Menu.Root>
  );
}

function ArtifactActions({
  artifact,
  version,
  moveTargets,
  onMoveToWorkstream,
}: {
  artifact: ArtifactSummary;
  version: number;
  moveTargets: ArtifactMoveTarget[];
  onMoveToWorkstream?: (artifact: ArtifactSummary, workstreamId: string) => void;
}) {
  const openUrl =
    artifact.kind === "html"
      ? artifactPageUrl(artifact.id, version)
      : artifactSourceUrl(artifact.id, version);
  const copyLink = () => {
    void navigator.clipboard
      ?.writeText(relayArtifactLink(artifact.id))
      .then(() => toast.success("Artifact link copied"))
      .catch(() => toast.error("Couldn't copy the link"));
  };
  return (
    <Menu.Root>
      <Menu.Trigger
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-hover hover:text-text max-[768px]:h-10 max-[768px]:w-10"
        aria-label="Artifact actions"
      >
        <MoreHorizontal size={15} />
      </Menu.Trigger>
      <Menu.Content side="bottom" align="end" className="min-w-[13rem]">
        <Menu.Item onClick={() => window.open(openUrl, "_blank", "noopener,noreferrer")}>
          <ExternalLink size={14} />
          Open in new tab
        </Menu.Item>
        <Menu.Item onClick={copyLink}>
          <Link2 size={14} />
          Copy link
        </Menu.Item>
        <Menu.Item
          onClick={() => {
            const a = document.createElement("a");
            a.href = artifactSourceUrl(artifact.id, version, true);
            a.download = "";
            a.click();
          }}
        >
          <Download size={14} />
          Download source
        </Menu.Item>
        {onMoveToWorkstream && moveTargets.length > 0 && (
          <>
            <Menu.Separator />
            <Menu.Sub>
              <Menu.SubTrigger>
                <FolderInput size={14} />
                Move to workstream
              </Menu.SubTrigger>
              <Menu.SubContent className="min-w-[12rem]">
                {moveTargets.map((target) => (
                  <Menu.Item
                    key={target.id}
                    onClick={() => onMoveToWorkstream(artifact, target.id)}
                  >
                    <span className="truncate">{target.name}</span>
                  </Menu.Item>
                ))}
              </Menu.SubContent>
            </Menu.Sub>
          </>
        )}
      </Menu.Content>
    </Menu.Root>
  );
}

function VersionMeta({
  artifact,
  version,
}: {
  artifact: ArtifactSummary;
  version: ArtifactVersionInfo;
}) {
  return (
    <div className="flex flex-col gap-1 border-b border-border/60 px-3 py-2 text-[0.6875rem] text-muted">
      {artifact.description && <p className="text-xs text-text">{artifact.description}</p>}
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        <span>
          v{version.n} · {formatTimeAgo(version.createdAt)} by
        </span>
        <ChatLinkChip chatId={version.instanceId} className={LINK_CHIP_CLASS} />
        {version.model && <span className="truncate">· {version.model}</span>}
      </div>
      {version.note && <p className="text-[0.6875rem] text-muted">“{version.note}”</p>}
    </div>
  );
}

/** The rendered page: sandboxed, themed, scrolling inside the panel. */
function ArtifactPageFrame({ artifact, n }: { artifact: ArtifactSummary; n: number }) {
  const { theme } = useTheme();
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The first URL is kept: a new fragment would reload the page.
  const [src] = useState(
    () =>
      artifactPageUrl(artifact.id, n) +
      htmlRenderThemeFragment(readHtmlRenderTheme(theme), { scroll: true }),
  );
  const postTheme = () => {
    frameRef.current?.contentWindow?.postMessage(
      { type: HTML_RENDER_THEME_MESSAGE, theme: readHtmlRenderTheme(theme) },
      "*",
    );
  };
  useEffect(postTheme, [theme]);
  return (
    <iframe
      ref={frameRef}
      src={src}
      title={artifact.title}
      sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      onLoad={postTheme}
      className="block h-full w-full border-0 bg-transparent"
    />
  );
}

function ArtifactDocument({ artifactId, n }: { artifactId: string; n: number }) {
  const { data, isLoading, isError } = useQuery(artifactSourceQueryOptions(artifactId, n));
  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size={16} />
      </div>
    );
  }
  if (isError || data === undefined) {
    return <p className="px-4 py-6 text-[0.8125rem] text-muted">This version is missing.</p>;
  }
  return (
    <div className="h-full min-h-0 overflow-y-auto px-4 py-3">
      <MarkdownContent text={data} />
    </div>
  );
}
