// src/client/resolve.ts
import type { HttpClient } from "./http";
import type {
  Application,
  Domain,
  GitProvider,
  PaginatedResponse,
  Repository,
  Server,
} from "./types";
import { getSlice } from "../completion/cache";
import { cacheList } from "../completion/populate";
import type { Entry, IndexKind } from "../completion/types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(identifier: string): boolean {
  return UUID.test(identifier);
}

function lookup(entries: Entry[], identifier: string): string | undefined {
  const bySlug = entries.find((e) => e.value === identifier);
  if (bySlug) return bySlug.id;
  const byName = entries.find((e) => e.name === identifier);
  return byName?.id;
}

async function resolve(
  kind: IndexKind,
  identifier: string,
  fetchRaw: () => Promise<readonly unknown[]>,
  label: string,
): Promise<string> {
  if (UUID.test(identifier)) return identifier;

  const cached = lookup(getSlice(kind), identifier);
  if (cached) return cached;

  const raw = await fetchRaw();
  const entries = cacheList(kind, raw);

  const found = lookup(entries, identifier);
  if (!found) {
    // Include candidate slugs to make the error actionable. Typo'd names are
    // the common case — listing what's actually available saves a round-trip
    // to `<resource> ls`.
    const CAP = 10;
    let message = `${label} '${identifier}' not found`;
    if (entries.length > 0) {
      const shown = entries.slice(0, CAP).map((e) => e.value);
      const remainder = entries.length - shown.length;
      message += `. available: ${shown.join(", ")}`;
      if (remainder > 0) message += ` (+${remainder} more)`;
    }
    const e = new Error(message) as Error & { exitCode: number };
    e.exitCode = 5;
    throw e;
  }
  return found;
}

export async function resolveServer(
  c: HttpClient,
  tenantId: string,
  identifier: string,
): Promise<string> {
  return resolve(
    "servers",
    identifier,
    () => c.get<Server[]>(`/tenants/${tenantId}/servers/`),
    "server",
  );
}

export async function resolveServerIds(
  c: HttpClient,
  tenantId: string,
  refs: readonly string[],
): Promise<string[]> {
  const ids: string[] = [];
  for (const ref of refs) ids.push(await resolveServer(c, tenantId, ref));
  return ids;
}

export async function resolveApp(
  c: HttpClient,
  tenantId: string,
  identifier: string,
): Promise<string> {
  return resolve(
    "apps",
    identifier,
    async () => {
      const res = await c.get<PaginatedResponse<Application>>(
        `/tenants/${tenantId}/applications/?limit=200`,
      );
      return res.items;
    },
    "application",
  );
}

export async function resolveDomain(
  c: HttpClient,
  tenantId: string,
  identifier: string,
): Promise<string> {
  return resolve(
    "domains",
    identifier,
    () => c.get<Domain[]>(`/tenants/${tenantId}/domains/`),
    "domain",
  );
}

export async function resolveRepo(
  c: HttpClient,
  tenantId: string,
  identifier: string,
): Promise<string> {
  return resolve(
    "repos",
    identifier,
    async () => {
      const res = await c.get<PaginatedResponse<Repository>>(
        `/tenants/${tenantId}/repositories/?limit=200`,
      );
      return res.items;
    },
    "repo",
  );
}

export async function resolveProvider(
  c: HttpClient,
  tenantId: string,
  identifier: string,
): Promise<string> {
  return resolve(
    "providers",
    identifier,
    () => c.get<GitProvider[]>(`/tenants/${tenantId}/git-providers`),
    "provider",
  );
}
