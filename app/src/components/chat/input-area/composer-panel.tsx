import { useRef, type ReactNode } from "react";
import type { ComposerEditorHandle } from "../composer-editor";
import { ComposerEditor } from "../composer-editor";
import { ComposerTextarea } from "../composer-textarea";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useNativeMobileComposer } from "@/hooks/use-native-mobile-composer";
import { useTaskMentionPopover, TaskMentionPopoverOverlay } from "../task-mention-popover";
import type { Task } from "@shared/types";

interface ComposerPanelProps {
  compact: boolean;
  projectId?: string;
  tasks: Task[] | null;
  disabled: boolean;
  value: string;
  placeholder: string;
  selectionOffset: number | null;
  onSelectionApplied: () => void;
  onChange: (value: string, selectionOffset: number) => void;
  onKeyDown: (event: React.KeyboardEvent) => void;
  enterContinuesBlocks: boolean;
  onPaste: (event: React.ClipboardEvent) => void;
  composerMenu: ReactNode;
  toolbar: ReactNode;
  composerRef: React.RefObject<ComposerEditorHandle | null>;
  /** When true, allow the editor to expand taller (e.g. empty chat with a pre-filled spin-off draft). */
  expanded?: boolean;
}

export function ComposerPanel({
  compact,
  projectId,
  tasks,
  disabled,
  value,
  placeholder,
  selectionOffset,
  onSelectionApplied,
  onChange,
  onKeyDown,
  enterContinuesBlocks,
  onPaste,
  composerMenu,
  toolbar,
  composerRef,
  expanded,
}: ComposerPanelProps) {
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const [nativeMobileComposer] = useNativeMobileComposer();
  const isCoarsePointer = useMediaQuery("(pointer: coarse)");
  // Native textarea on touch devices by default (Settings → General can turn it off).
  const Editor = nativeMobileComposer && isCoarsePointer ? ComposerTextarea : ComposerEditor;
  const { popoverState, close: closeTaskPopover } = useTaskMentionPopover(editorContainerRef, {
    projectId,
    tasks,
  });

  return (
    <>
      <form autoComplete="off" onSubmit={(event) => event.preventDefault()}>
        <div ref={editorContainerRef}>
          <Editor
            ref={composerRef}
            value={value}
            placeholder={placeholder}
            placeholderClassName={
              compact
                ? "px-3 pt-2.5 pb-1.5 text-[15px] leading-snug"
                : "px-4 pt-3 pb-1 text-[13px] leading-normal"
            }
            disabled={disabled}
            selectionOffset={selectionOffset}
            onSelectionApplied={onSelectionApplied}
            onChange={onChange}
            onKeyDown={onKeyDown}
            enterContinuesBlocks={enterContinuesBlocks}
            onPaste={onPaste}
            className={
              compact
                ? `min-h-[44px] ${expanded ? "max-h-[50vh]" : "max-h-[88px]"} overflow-y-auto bg-transparent px-3 pt-2.5 pb-1.5 text-[16px] leading-snug text-text outline-none placeholder:text-muted ${disabled ? "opacity-40" : ""}`
                : `min-h-[52px] ${expanded ? "max-h-[50vh]" : "max-h-[140px]"} overflow-y-auto bg-transparent px-4 pt-3 pb-1 text-sm leading-normal text-text outline-none placeholder:text-muted ${disabled ? "opacity-40" : ""}`
            }
          />
        </div>
      </form>
      <TaskMentionPopoverOverlay popoverState={popoverState} onClose={closeTaskPopover} />
      {composerMenu}
      {toolbar}
    </>
  );
}
