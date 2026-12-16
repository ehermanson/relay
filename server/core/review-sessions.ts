import type { InstanceInfo } from "#core/types.js";

/**
 * Legacy review chats: created before Code Review ran as a delegated task
 * (`delegation.role: "review"`), they link to their source chat by instance
 * id or provider session. Only deletion still needs the link: a source's old
 * reviews go with it. The UI matches them itself (`lib/review-session.ts`).
 */
function reviewBelongsToSource(source: InstanceInfo, candidate: InstanceInfo): boolean {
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

export function getAttachedReviewIds(source: InstanceInfo, candidates: InstanceInfo[]): string[] {
  return candidates
    .filter((candidate) => candidate.id !== source.id && reviewBelongsToSource(source, candidate))
    .map((candidate) => candidate.id);
}
