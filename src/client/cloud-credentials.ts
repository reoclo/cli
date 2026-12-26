// src/client/cloud-credentials.ts
//
// AWS and Hetzner credentials by label or id, for the commands that act in a
// tenant's own cloud account: build pools, test pools and provider firewalls.
import type { ApiClient } from "./api-client";
import { EXIT } from "./exit-codes";
import { exitError } from "./repo-deploy";
import { badUsage } from "../util/parse-flag";

export interface CloudCredential { id: string; label: string; provider: string }

export interface CredentialFilter {
  /** Only credentials for this provider; any cloud provider when undefined. */
  provider?: string | undefined;
  /** How the caller picks one when a label names credentials of several providers. */
  ambiguous: string;
}

/** The AWS or Hetzner credential for a label or id. */
export async function findCloudCredential(
  client: ApiClient,
  tid: string,
  ref: string,
  filter: CredentialFilter,
): Promise<CloudCredential> {
  const { provider } = filter;
  const all = await client.get<CloudCredential[]>(`/tenants/${tid}/cloud-credentials`);
  const matches = all.filter(
    (c) => (c.id === ref || c.label === ref) && (provider === undefined || c.provider === provider) && c.provider !== "cloudflare",
  );
  const [only] = matches;
  if (matches.length === 1 && only) return only;
  if (matches.length > 1) throw badUsage(`credential '${ref}' matches several providers; ${filter.ambiguous}`);
  throw exitError(`${provider ?? "cloud"} credential '${ref}' not found`, EXIT.NOT_FOUND);
}
