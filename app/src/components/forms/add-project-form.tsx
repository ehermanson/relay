import { useState, useEffect, useRef, useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Folder, FolderPlus, GitBranch, Loader2, Search } from "lucide-react";
import { canChooseFolders, getDesktop } from "@/lib/desktop";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { browsePath, fetchGitRepos } from "../../lib/api";

interface AddProjectFormProps {
  onSubmit: (directory: string) => void;
  onCancel: () => void;
  error?: string | null;
  /** Directories already registered as projects (grayed out) */
  registeredDirs?: Set<string>;
}

type Row = { dir: string; kind: "repo" | "folder" | "path"; isGit: boolean };

/** A query that names a path (`/…` or `~…`) browses folders instead of searching repos. */
function isPathQuery(query: string): boolean {
  return query.startsWith("/") || query.startsWith("~");
}

function expandHome(query: string, home: string): string | null {
  if (!query.startsWith("~")) return query;
  if (!home) return null;
  return home.replace(/\/$/, "") + query.slice(1);
}

function stripTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

export function AddProjectForm({ onSubmit, onCancel, error, registeredDirs }: AddProjectFormProps) {
  const {
    data: repos = [],
    isLoading: loading,
    isError: scanError,
  } = useQuery({ queryKey: ["gitRepos"], queryFn: fetchGitRepos });
  const [choosing, setChoosing] = useState(false);
  const [chooserError, setChooserError] = useState<string>();
  const desktop = getDesktop();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const pathMode = isPathQuery(query);
  const { data: homeData } = useQuery({
    queryKey: ["browse", ""],
    queryFn: () => browsePath(""),
    enabled: pathMode && query.startsWith("~"),
    staleTime: Infinity,
  });
  const expanded = pathMode ? expandHome(query, homeData?.home ?? "") : null;
  const { data: browseData, isFetching: browsing } = useQuery({
    queryKey: ["browse", expanded, "git"],
    queryFn: () => browsePath(expanded!, { gitOnly: true }),
    enabled: Boolean(expanded),
    placeholderData: keepPreviousData,
  });

  const rows = useMemo<Row[]>(() => {
    if (pathMode) {
      if (!expanded) return [];
      const gitSet = new Set(browseData?.gitRepos ?? []);
      // `keepPreviousData` can still hold the last prefix's listing; keep only
      // folders that complete what is typed now, so Tab/Enter never pick a
      // stale row.
      const prefix = expanded.toLowerCase();
      const folders: Row[] = (browseData?.directories ?? [])
        .filter((dir) => dir.toLowerCase().startsWith(prefix) && dir.length >= prefix.length)
        .map((dir) => ({
          dir,
          kind: "folder",
          isGit: gitSet.has(dir),
        }));
      const typed = stripTrailingSlash(expanded.trim());
      const typedRow: Row[] =
        typed && !folders.some((f) => f.dir === typed)
          ? [{ dir: typed, kind: "path", isGit: false }]
          : [];
      return [...typedRow, ...folders];
    }
    const q = query.trim().toLowerCase();
    const matched = q
      ? repos.filter((r) => {
          const name = r.split("/").pop()!.toLowerCase();
          return name.includes(q) || r.toLowerCase().includes(q);
        })
      : repos;
    return matched.map((dir) => ({ dir, kind: "repo", isGit: true }));
  }, [pathMode, expanded, browseData, repos, query]);

  // Reset the highlight whenever the rows change, so an index never silently
  // points at a different folder after results update.
  const rowsKey = rows.map((r) => `${r.kind}:${r.dir}`).join("\n");
  useEffect(() => {
    setActiveIndex(-1);
  }, [rowsKey]);

  // Scroll active item into view
  useEffect(() => {
    if (activeIndex < 0) return;
    const items = listRef.current?.querySelectorAll(".repo-item");
    if (items?.[activeIndex]) {
      items[activeIndex].scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  const handleSelect = (dir: string) => {
    if (registeredDirs?.has(dir)) return;
    onSubmit(dir);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, rows.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Tab" && pathMode) {
      // Complete into the highlighted (or first) folder.
      const target = rows[activeIndex] ?? rows.find((r) => r.kind === "folder");
      if (target && target.kind === "folder") {
        e.preventDefault();
        setQuery(target.dir + "/");
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = rows[activeIndex] ?? (pathMode ? rows[0] : undefined);
      if (target) handleSelect(target.dir);
    } else if (e.key === "Escape") {
      onCancel();
    }
  };

  const renderRow = (row: Row, i: number) => {
    const { dir } = row;
    const name = dir.split("/").pop() || dir;
    const parent = dir.slice(0, -(name.length + 1));
    const isRegistered = registeredDirs?.has(dir);
    const Icon = row.kind === "path" ? FolderPlus : row.isGit ? GitBranch : Folder;
    return (
      <button
        key={`${row.kind}:${dir}`}
        type="button"
        className={`repo-item flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors ${
          isRegistered
            ? "cursor-default opacity-40"
            : i === activeIndex
              ? "bg-accent-dim"
              : "hover:bg-surface-hover"
        }`}
        onMouseDown={(e) => {
          e.preventDefault();
          handleSelect(dir);
        }}
        onMouseEnter={() => setActiveIndex(i)}
      >
        <Icon
          size={14}
          strokeWidth={2}
          className={`shrink-0 ${row.isGit ? "text-green-400" : "text-muted"}`}
        />
        <div className="min-w-0 flex-1">
          <div
            className={`truncate text-[0.8125rem] font-medium ${i === activeIndex ? "text-accent" : "text-text"}`}
          >
            {row.kind === "path" ? `Add ${name || dir}` : name}
            {isRegistered && (
              <span className="ml-1.5 text-[0.6875rem] font-normal text-muted">(added)</span>
            )}
          </div>
          <div className="truncate text-[0.6875rem] text-muted/60">
            {row.kind === "path" ? dir : parent}
          </div>
        </div>
      </button>
    );
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="relative">
        <Search
          size={14}
          className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted"
        />
        <Input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search repos, or type a path (~/…)"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          className="pl-8"
        />
      </div>

      {canChooseFolders(desktop) && (
        <Button
          disabled={choosing}
          onClick={async () => {
            setChoosing(true);
            setChooserError(undefined);
            try {
              const directory = await desktop.chooseDirectory();
              if (directory) {
                if (registeredDirs?.has(directory))
                  setChooserError("This Project is already added.");
                else onSubmit(directory);
              }
            } catch {
              setChooserError("Could not open the folder chooser.");
            } finally {
              setChoosing(false);
            }
          }}
        >
          {choosing ? "Choosing…" : "Choose Project folder…"}
        </Button>
      )}
      {chooserError && (
        <p role="alert" className="text-[0.6875rem] text-red-400">
          {chooserError}
        </p>
      )}
      {error && <p className="text-[0.6875rem] text-red-400">{error}</p>}
      {!pathMode && (
        <p className="text-[0.6875rem] text-muted">
          Any folder works, git or not: type a path starting with / or ~ to browse.
        </p>
      )}

      <div
        ref={listRef}
        className="max-h-[280px] overflow-y-auto rounded-lg border border-border bg-surface-raised"
      >
        {pathMode ? (
          rows.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-6 text-[0.8125rem] text-muted">
              {(browsing || !expanded) && <Loader2 size={14} className="animate-spin" />}
              {browsing || !expanded ? "Looking…" : "No folders here"}
            </div>
          ) : (
            rows.map((row, i) => renderRow(row, i))
          )
        ) : loading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-muted">
            <Loader2 size={14} className="animate-spin" />
            <span className="text-[0.8125rem]">Scanning for repos...</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="py-6 text-center text-[0.8125rem] text-muted">
            {scanError
              ? "Failed to scan for repos"
              : repos.length === 0
                ? "No git repos found"
                : "No matches"}
          </div>
        ) : (
          rows.map((row, i) => renderRow(row, i))
        )}
      </div>
    </div>
  );
}
