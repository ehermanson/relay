/**
 * The Workstream page's document view lives in the URL, so browser back
 * returns to the page and a document is linkable: `?doc=<path in folder>` for
 * a folder file, `?artifact=<id>[&v=<n>]` for an artifact.
 */
export interface WorkstreamRouteSearch {
  doc?: string;
  artifact?: string;
  v?: number;
}

export function validateWorkstreamSearch(search: Record<string, unknown>): WorkstreamRouteSearch {
  const v = typeof search.v === "number" ? search.v : Number(search.v);
  return {
    doc: typeof search.doc === "string" && search.doc ? search.doc : undefined,
    artifact: typeof search.artifact === "string" && search.artifact ? search.artifact : undefined,
    v: Number.isInteger(v) && v > 0 ? v : undefined,
  };
}
