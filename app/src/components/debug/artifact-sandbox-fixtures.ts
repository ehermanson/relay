import type { QueryClient } from "@tanstack/react-query";
import type { ArtifactSummary, ArtifactVersionInfo } from "@shared/artifacts";
import type { ChatItem } from "@/lib/chat-types";

/**
 * `/sandbox` fixtures for artifacts: cards in a chat, chips in prose, and the
 * Artifacts panel. Seeded straight into the query cache, so the chip titles
 * and the Markdown viewer work without a server; HTML pages need a real one.
 */

const DOC_ID = "a1111111-2222-4333-8444-555566667777";
const PAGE_ID = "b1111111-2222-4333-8444-555566667777";
const CHAT_ID = "sandbox-instance";

const DOC: ArtifactSummary = {
  id: DOC_ID,
  accountId: "default",
  instanceId: CHAT_ID,
  title: "Launch plan",
  kind: "markdown",
  description: "What ships in the December release and who owns each part",
  latestVersion: 3,
  createdAt: Date.now() - 3 * 86_400_000,
  updatedAt: Date.now() - 20 * 60_000,
  updatedBy: CHAT_ID,
};

const PAGE: ArtifactSummary = {
  id: PAGE_ID,
  accountId: "default",
  workstreamId: "ws-sandbox",
  instanceId: CHAT_ID,
  title: "Weekly metrics dashboard",
  kind: "html",
  description: "Signups, activation and retention, refreshed every Monday",
  latestVersion: 1,
  createdAt: Date.now() - 86_400_000,
  updatedAt: Date.now() - 86_400_000,
};

const version = (n: number, note?: string): ArtifactVersionInfo => ({
  n,
  instanceId: CHAT_ID,
  provider: n === 2 ? "codex" : "claude",
  model: n === 2 ? "gpt-5.5-codex" : "claude-opus-5-5",
  ...(note ? { note } : {}),
  bytes: 1200 + n * 100,
  createdAt: Date.now() - (4 - n) * 86_400_000,
});

const DOC_VERSIONS = [
  version(1, "First draft"),
  version(2, "Added owners"),
  version(3, "Cut scope"),
];
const DOC_SOURCE = `# Launch plan

## In scope

- **Artifacts** — named, versioned documents any chat can read
- Workstream listing and the \`@\` menu

## Owners

| Part | Owner |
| --- | --- |
| Storage and tools | Claude chat |
| Viewer | Codex chat |

> Cut: comments and live data move to the next release.
`;

export const ARTIFACT_SANDBOX_LIST: ArtifactSummary[] = [DOC, PAGE];

/** Put the fixtures in the query cache the chips and viewer read. */
export function seedArtifactFixtures(queryClient: QueryClient): void {
  queryClient.setQueryData(["artifacts", "one", DOC_ID], {
    artifact: DOC,
    versions: DOC_VERSIONS,
  });
  queryClient.setQueryData(["artifacts", "one", PAGE_ID], {
    artifact: PAGE,
    versions: [version(1, "Initial dashboard")],
  });
  for (const v of DOC_VERSIONS) {
    queryClient.setQueryData(
      ["artifacts", "source", DOC_ID, v.n],
      v.n === 3 ? DOC_SOURCE : DOC_SOURCE.replace("> Cut:", `> Draft ${v.n}:`),
    );
  }
  queryClient.setQueryData(["artifacts", "chat", CHAT_ID], ARTIFACT_SANDBOX_LIST);
}

export function artifactSceneItems(): ChatItem[] {
  return [
    {
      kind: "user",
      text: "Write up the launch plan as an artifact and build the metrics dashboard.",
    },
    {
      kind: "artifact",
      artifact: {
        artifactId: DOC_ID,
        version: 1,
        title: "Launch plan",
        kind: "markdown",
        note: "First draft",
        created: true,
      },
    },
    {
      kind: "artifact",
      artifact: {
        artifactId: PAGE_ID,
        version: 1,
        title: "Weekly metrics dashboard",
        kind: "html",
        created: true,
      },
    },
    {
      kind: "artifact",
      artifact: {
        artifactId: DOC_ID,
        version: 3,
        title: "Launch plan",
        kind: "markdown",
        note: "Cut scope",
      },
    },
    {
      kind: "assistant",
      text: `The plan is in relay://artifact/${DOC_ID} (version 3 cuts comments; [the first draft](relay://artifact/${DOC_ID}@1) had them), and the dashboard is relay://artifact/${PAGE_ID}. A missing one renders inert: relay://artifact/c1111111-2222-4333-8444-555566667777.`,
    },
  ] as ChatItem[];
}
