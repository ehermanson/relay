import { toast } from "sonner";
import { chatLinkFor } from "./chat-links";

/**
 * Copy a chat's `relay://chat/<id>` link: pasted into another chat it renders
 * as a chip with the live title, and agents' Relay tools accept it as-is.
 */
export function copyChatLink(chatId: string): void {
  navigator.clipboard.writeText(chatLinkFor(chatId)).then(
    () => toast.success("Chat ID copied"),
    () => toast.error("Couldn't copy chat ID"),
  );
}
