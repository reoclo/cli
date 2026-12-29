import { expect, test } from "bun:test";
import { z } from "zod";
import { registerGitProviderTools } from "../../../src/mcp/tools/git-providers";
import type { McpRegistrationContext, OrgScope } from "../../../src/mcp/tools/context";

type Registered = {
  name: string;
  schema: z.ZodRawShape;
  cb: (args: Record<string, unknown>) => Promise<unknown>;
};

function harness(): { registry: Registered[]; posts: Array<{ path: string; body: unknown }> } {
  const registry: Registered[] = [];
  const server = {
    tool(name: string, ...rest: unknown[]) {
      registry.push({
        name,
        schema: rest[rest.length - 2] as z.ZodRawShape,
        cb: rest[rest.length - 1] as Registered["cb"],
      });
    },
  };
  const posts: Array<{ path: string; body: unknown }> = [];
  const client = {
    post: (path: string, body: unknown) => {
      posts.push({ path, body });
      return Promise.resolve({});
    },
  } as unknown as McpRegistrationContext["client"];
  const ctx: McpRegistrationContext = {
    client,
    orgParam: { organization: z.string().min(1) },
    resolveOrg: (): Promise<OrgScope> => Promise.resolve({ tenantId: "T-ACME", client }),
  };
  registerGitProviderTools(server as never, ctx);
  return { registry, posts };
}

function createTool(registry: Registered[]): Registered {
  const found = registry.find((t) => t.name === "create_git_provider");
  if (!found) throw new Error("create_git_provider not registered");
  return found;
}

test("create_git_provider creates a GitLab provider when asked", async () => {
  const { registry, posts } = harness();
  const args = z.object(createTool(registry).schema).parse({
    organization: "acme",
    provider_type: "gitlab",
    name: "GitLab",
    slug: "gitlab",
    instance_url: "https://gitlab.com",
    oauth_client_id: "client",
  });

  await createTool(registry).cb(args);

  expect(posts).toEqual([
    {
      path: "/tenants/T-ACME/git-providers",
      body: {
        provider_type: "gitlab",
        scope: "tenant",
        name: "GitLab",
        slug: "gitlab",
        instance_url: "https://gitlab.com",
        oauth_client_id: "client",
      },
    },
  ]);
});

test("create_git_provider defaults to Gitea and refuses GitHub", () => {
  const { registry } = harness();
  const schema = z.object(createTool(registry).schema);
  const base = { organization: "acme", name: "Forge", slug: "forge", instance_url: "https://git.example.com" };

  expect(schema.parse(base).provider_type).toBe("gitea");
  expect(schema.safeParse({ ...base, provider_type: "github" }).success).toBe(false);
});
