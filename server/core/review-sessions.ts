import type { InstanceInfo } from "#core/types.js";

export function reviewBelongsToSource(source: InstanceInfo, candidate: InstanceInfo): boolean {
  const review = candidate.review;
  if (!review) return false;
  if (review.sourceInstanceId === source.id) return true;
  return (
    !!review.sourceSessionId &&
    !!source.sessionId &&
    review.sourceSessionId === source.sessionId &&
    candidate.workingDirectory === source.workingDirectory
  );
}

export function compareReviewRecency(a: InstanceInfo, b: InstanceInfo): number {
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  return b.lastActivityAt - a.lastActivityAt;
}

export function pickPreferredAttachedReview(
  source: InstanceInfo,
  candidates: InstanceInfo[],
  preferredId?: string,
): InstanceInfo | undefined {
  let best: InstanceInfo | undefined;
  for (const candidate of candidates) {
    if (!reviewBelongsToSource(source, candidate)) continue;
    if (preferredId && candidate.id === preferredId) return candidate;
    if (!best || compareReviewRecency(candidate, best) < 0) best = candidate;
  }
  return best;
}

// Build once per snapshot. Stable sort preserves input order for equal timestamps,
// including when the two identities point at different reviews.
export function indexReviews(infos: InstanceInfo[]) {
  const reviews = infos.filter((info) => info.review).sort(compareReviewRecency);
  const byId = new Map(reviews.map((info) => [info.id, info]));
  const rank = new Map(reviews.map((info, index) => [info, index]));
  const direct = new Map<string, InstanceInfo[]>();
  const sessions = new Map<string, InstanceInfo[]>();
  function add(map: Map<string, InstanceInfo[]>, key: string, info: InstanceInfo) {
    const group = map.get(key);
    if (group) group.push(info);
    else map.set(key, [info]);
  }
  for (const info of reviews) {
    const { sourceInstanceId, sourceSessionId } = info.review!;
    if (sourceInstanceId) add(direct, sourceInstanceId, info);
    if (sourceSessionId)
      add(sessions, JSON.stringify([sourceSessionId, info.workingDirectory]), info);
  }

  return (source: InstanceInfo, excludeSelf = false): string | undefined => {
    if (source.reviewInstanceId) {
      const preferred = byId.get(source.reviewInstanceId);
      if (preferred && reviewBelongsToSource(source, preferred)) return preferred.id;
    }
    const first = (group?: InstanceInfo[]) =>
      excludeSelf && group?.[0]?.id === source.id ? group[1] : group?.[0];
    const a = first(direct.get(source.id));
    const b =
      source.sessionId && sessions.size
        ? first(sessions.get(JSON.stringify([source.sessionId, source.workingDirectory])))
        : undefined;
    if (!a || !b) return (a ?? b)?.id;
    return rank.get(a)! < rank.get(b)! ? a.id : b.id;
  };
}

export function attachReviewLinks(infos: InstanceInfo[]): InstanceInfo[] {
  const lookup = indexReviews(infos);
  for (const info of infos) info.reviewInstanceId = lookup(info);
  return infos;
}

export function getAttachedReviewIds(
  source: InstanceInfo,
  candidates: InstanceInfo[],
  excludingId?: string,
): string[] {
  return candidates
    .filter(
      (candidate) =>
        candidate.id !== source.id &&
        candidate.id !== excludingId &&
        reviewBelongsToSource(source, candidate),
    )
    .sort(compareReviewRecency)
    .map((candidate) => candidate.id);
}
