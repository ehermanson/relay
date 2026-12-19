/**
 * Claude stop reasons that deserve a visible notice instead of a silent end of turn.
 *
 * Every other stop reason (`end_turn`, `tool_use`, `pause_turn`, and values
 * Relay doesn't know yet) ends the turn normally with no notice.
 */
export const CONTEXT_WINDOW_EXCEEDED_STOP_REASON = "model_context_window_exceeded";

export const CONTEXT_WINDOW_EXCEEDED_NOTICE =
  "Claude stopped because the context window is full, so this reply may be cut off. Run /compact or start a new chat to continue.";

/** Text of the warning to show for a stop reason, or undefined when it ends the turn quietly. */
export function claudeStopReasonNotice(stopReason: unknown): string | undefined {
  return stopReason === CONTEXT_WINDOW_EXCEEDED_STOP_REASON
    ? CONTEXT_WINDOW_EXCEEDED_NOTICE
    : undefined;
}
