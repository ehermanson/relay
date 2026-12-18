/**
 * Pure frontend helpers for Automations: visibility filtering and
 * `relay://automation/<id>` link parsing.
 */

import type { InstanceInfo } from "@shared/types";

export const AUTOMATION_LINK_PREFIX = "relay://automation/";

/**
 * Whether an instance is a quiet, unsurfaced Automation run chat.
 * Unsurfaced runs live in the Automation's run history and stay out of the
 * Inbox, project chat lists, unread counts, and generic desktop notifications
 * until they report attention, fail, need input, or a user interacts with them.
 */
export function isUnsurfacedAutomationRun(instance: Pick<InstanceInfo, "automation">): boolean {
  return Boolean(instance.automation && !instance.automation.surfacedAt);
}

/** Parse a `relay://automation/<id>` link into its automation id, or null. */
export function parseAutomationLinkHref(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed.startsWith(AUTOMATION_LINK_PREFIX)) return null;
  const rest = trimmed.slice(AUTOMATION_LINK_PREFIX.length).replace(/\/+$/, "");
  if (!rest || rest.includes("/") || /\s/.test(rest)) return null;
  return rest;
}

const AUTOMATION_LINK_RE = /relay:\/\/automation\/[A-Za-z0-9._-]+/g;

export type AutomationLinkSegment =
  | { kind: "text"; text: string }
  | { kind: "automation"; href: string };

export function splitAutomationLinks(text: string): AutomationLinkSegment[] {
  const segments: AutomationLinkSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(AUTOMATION_LINK_RE)) {
    const start = match.index ?? 0;
    let href = match[0];
    while (href.length > AUTOMATION_LINK_PREFIX.length && /[.,;:!?)]$/.test(href)) {
      href = href.slice(0, -1);
    }
    if (start > lastIndex) {
      segments.push({ kind: "text", text: text.slice(lastIndex, start) });
    }
    segments.push({ kind: "automation", href });
    lastIndex = start + href.length;
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", text: text.slice(lastIndex) });
  }
  return segments;
}
