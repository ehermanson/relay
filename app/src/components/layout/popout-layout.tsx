import { useEffect, useRef } from "react";
import { Outlet, useLocation, useRouter } from "@tanstack/react-router";
import { AppToaster } from "@/components/layout/app-layout";
import { SettingsDialog } from "@/components/settings/settings-dialog";
import { WorkstreamDialogs } from "@/components/workstreams/workstream-dialogs";
import { useWSState } from "@/context/websocket-context";
import { useArtifactChangeSubscription } from "@/hooks/use-artifacts";
import { closeChatPopout, popoutChatId } from "@/hooks/use-chat-popouts";
import { getDesktop } from "@/lib/desktop";
import { useTheme } from "@/stores/theme-store";

/**
 * The layout of a pop-out window: one chat, no sidebar. The window holds that
 * chat for its whole life, so a link to anywhere else opens in a full window
 * and this one stays where it is.
 */
export function PopoutLayout({ path }: { path: string }) {
  const location = useLocation();
  const router = useRouter();
  const { instances } = useWSState();
  const chatId = popoutChatId(path);
  const name = instances.find((instance) => instance.id === chatId)?.name;
  const { theme } = useTheme();
  useArtifactChangeSubscription();

  useEffect(() => {
    void getDesktop()
      ?.setTheme(theme)
      .catch(() => {});
  }, [theme]);

  useEffect(() => {
    document.title = name || "Relay";
  }, [name]);

  const lastBounce = useRef({ at: 0, href: "" });
  useEffect(() => {
    if (location.pathname === path) return;
    // Landing on Home, or being sent straight back to the same place, means
    // the chat's route can't load (its project is gone): retrying would loop.
    const now = Date.now();
    const bounced = lastBounce.current.href === location.href && now - lastBounce.current.at < 3000;
    if (location.pathname === "/" || bounced) {
      if (chatId) closeChatPopout(chatId);
      return;
    }
    lastBounce.current = { at: now, href: location.href };
    void getDesktop()
      ?.showInMainWindow?.(location.href)
      .catch(() => {});
    router.history.replace(path);
  }, [location.pathname, location.href, path, router, chatId]);

  return (
    <>
      <div className="app-shell">
        <div className="app-shell-inner">
          <main className="app-shell-content flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-bg">
            <Outlet />
          </main>
        </div>
      </div>
      <AppToaster />
      <WorkstreamDialogs />
      <SettingsDialog />
    </>
  );
}
