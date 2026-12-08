/**
 * A folder file shown full-panel on the Workstream page: Markdown rendered,
 * HTML in the same opaque-origin sandbox as `html_render` and artifact pages.
 * Read live from the user's folder: no versions, no copy, no writes.
 */

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { HTML_RENDER_THEME_MESSAGE, htmlRenderThemeFragment } from "@shared/html-render";
import { workstreamDocumentFileUrl, type WorkstreamDocument } from "@shared/workstream-documents";
import { ArtifactKindIcon } from "@/components/artifacts/artifact-kind-icon";
import { readHtmlRenderTheme } from "@/components/chat/html-render-card";
import { MarkdownContent } from "@/components/chat/markdown-content";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { workstreamDocumentTextQueryOptions } from "@/hooks/use-workstream-documents";
import { ApiError } from "@/lib/api";
import { formatTimeAgo } from "@/lib/utils";
import { useTheme } from "@/stores/theme-store";

export function WorkstreamFolderDocumentView({
  workstreamId,
  path,
  document,
  folderPath,
}: {
  workstreamId: string;
  path: string;
  /** The listing's entry, when the file is listed (title, kind, time). */
  document?: WorkstreamDocument;
  folderPath?: string | null;
}) {
  const kind = document?.kind ?? (/\.html?$/i.test(path) ? "html" : "markdown");
  const url = workstreamDocumentFileUrl(workstreamId, path);
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="flex min-w-0 items-center gap-2 border-b border-border/70 px-4 py-2 max-[768px]:px-3">
        <ArtifactKindIcon kind={kind} size={14} className="shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[0.875rem] font-medium text-text-bright">
              {document?.title ?? path.split("/").pop()}
            </span>
            <span className="shrink-0 rounded bg-surface-hover px-1.5 py-px text-[0.625rem] font-medium text-muted">
              Folder file · live
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-muted">
            <span
              className="truncate font-mono"
              title={folderPath ? `${folderPath}/${path}` : path}
            >
              {path}
            </span>
            {document && (
              <span className="shrink-0">· updated {formatTimeAgo(document.mtime)}</span>
            )}
          </div>
        </div>
        <Tooltip content="Open in new tab">
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open in new tab"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-hover hover:text-text max-[768px]:h-10 max-[768px]:w-10"
          >
            <ExternalLink size={14} />
          </a>
        </Tooltip>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {document?.tooLarge ? (
          <Notice>This file is too large to show here (over 2 MB).</Notice>
        ) : kind === "html" ? (
          <FolderPageFrame key={url} url={url} title={document?.title ?? path} />
        ) : (
          <FolderMarkdown workstreamId={workstreamId} path={path} />
        )}
      </div>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-6 text-[0.8125rem] text-muted">{children}</p>;
}

function FolderMarkdown({ workstreamId, path }: { workstreamId: string; path: string }) {
  const { data, isLoading, error } = useQuery(
    workstreamDocumentTextQueryOptions(workstreamId, path),
  );
  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size={16} />
      </div>
    );
  }
  if (data === undefined) {
    const status = error instanceof ApiError ? error.status : undefined;
    return (
      <Notice>
        {status === 404
          ? "This file is no longer in the folder, or isn't a document Relay shows."
          : "Couldn't read this file."}
      </Notice>
    );
  }
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-6 py-5 max-[768px]:px-4">
        <MarkdownContent text={data} />
      </div>
    </div>
  );
}

/** The page, sandboxed with no same-origin access, themed and scrolling inside the panel. */
function FolderPageFrame({ url, title }: { url: string; title: string }) {
  const { theme } = useTheme();
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The first URL is kept: a new fragment would reload the page.
  const [src] = useState(
    () => url + htmlRenderThemeFragment(readHtmlRenderTheme(theme), { scroll: true }),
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
      title={title}
      sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      onLoad={postTheme}
      className="block h-full w-full border-0 bg-transparent"
    />
  );
}
