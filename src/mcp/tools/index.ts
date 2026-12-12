// src/mcp/tools/index.ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { McpRegistrationContext } from "./context";
import { registerApplicationTools } from "./applications";
import { registerAuthTools } from "./auth";
import { registerBuildTools } from "./builds";
import { registerDashboardSeriesTool } from "./dashboard-series";
import { registerDashboardTools } from "./dashboards";
import { registerDeploymentTools } from "./deployments";
import { registerDomainTools } from "./domains";
import { registerFindingTools } from "./findings";
import { registerGitProviderTools } from "./git-providers";
import { registerGroupTools } from "./groups";
import { registerLogTools } from "./logs";
import { registerMonitorTools } from "./monitors";
import { registerOtherTools } from "./other";
import { registerRuntimeTools } from "./runtime";
import { registerScheduledOperationTools } from "./scheduled-operations";
import { registerSecretProjectTools } from "./secrets";
import { registerSecurityTools } from "./security";
import { registerServerTools } from "./servers";
import { registerStatusPageTools } from "./status-pages";
import { registerTestingTools } from "./testing";
import { registerTrafficTools } from "./traffic";
import { registerTunnelTools } from "./tunnels";
import { registerVolumeTools } from "./volumes";

export type { McpRegistrationContext } from "./context";

export function registerAllTools(server: McpServer, ctx: McpRegistrationContext): void {
  registerServerTools(server, ctx);
  registerApplicationTools(server, ctx);
  registerDeploymentTools(server, ctx);
  registerBuildTools(server, ctx);
  registerTestingTools(server, ctx);
  registerDashboardTools(server, ctx);
  registerDashboardSeriesTool(server, ctx);
  registerGroupTools(server, ctx);
  registerLogTools(server, ctx);
  registerFindingTools(server, ctx);
  registerSecurityTools(server, ctx);
  registerDomainTools(server, ctx);
  registerGitProviderTools(server, ctx);
  registerMonitorTools(server, ctx);
  registerStatusPageTools(server, ctx);
  registerTrafficTools(server, ctx);
  registerTunnelTools(server, ctx);
  registerOtherTools(server, ctx);
  registerRuntimeTools(server, ctx);
  registerVolumeTools(server, ctx);
  registerAuthTools(server, ctx);
  registerScheduledOperationTools(server, ctx);
  registerSecretProjectTools(server, ctx);
}
