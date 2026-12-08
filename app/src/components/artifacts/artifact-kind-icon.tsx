import { FileText, PanelTop } from "lucide-react";
import type { ArtifactKind } from "@shared/artifacts";

/** HTML pages and Markdown documents, told apart at a glance. */
export function ArtifactKindIcon({
  kind,
  size = 12,
  className,
}: {
  kind: ArtifactKind;
  size?: number;
  className?: string;
}) {
  const Icon = kind === "html" ? PanelTop : FileText;
  return <Icon size={size} className={className ?? "shrink-0"} />;
}
