import type { HttpBindings } from "@hono/node-server";
import type { Session } from "#core/types.js";
import type { AuthManager } from "#server/auth.js";
import type { AutomationManager } from "#core/automation-manager.js";
import type { InstanceManager } from "#core/instance-manager.js";
import type { RelayConfig } from "#server/config.js";
import type { UpdateService } from "#server/update-manager.js";
import type { PushNotifications } from "#server/push-notifications.js";
import type {
  NativeOpenRequest,
  NativeOpenTargetsResponse,
  ProviderCapabilities,
  ProviderDescriptor,
  ProviderKind,
  ProviderModelOption,
} from "#core/types.js";

export interface HttpDeps {
  config: RelayConfig;
  auth: AuthManager;
  instanceManager: InstanceManager;
  automationManager?: AutomationManager;
  startedAt: number;
  packageVersion: string;
  selfGitInfo: { branch: string; isWorktree: boolean } | null;
  uiDistDir: string;
  indexHtmlPath: string;
  getConnectionCount?: () => number;
  getTunnelUrl?: () => string | null;
  getProviderModels: (provider: ProviderKind) => Promise<ProviderModelOption[]>;
  getProviderCapabilities: (provider: ProviderKind) => ProviderCapabilities;
  getAvailableProviders: () => ProviderDescriptor[];
  getOpenTargets: (targetPath: string) => Promise<NativeOpenTargetsResponse>;
  openNativePath: (request: NativeOpenRequest) => Promise<void>;
  getGitRepos: () => Promise<string[]>;
  updateManager: UpdateService;
  pushNotifications?: PushNotifications;
}

export interface ContextVariables {
  session: Session | null;
  isAuthenticated: boolean;
}

export interface AppEnv {
  Bindings: HttpBindings;
  Variables: ContextVariables;
}
