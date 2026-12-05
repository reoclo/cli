// scripts/build-all.ts
import { mkdirSync } from "node:fs";
import { buildWireguard, embedWireguard } from "./wireguard";

const targets = [
  { name: "linux-x64", bun: "bun-linux-x64" },
  { name: "linux-x64-musl", bun: "bun-linux-x64-musl" },
  { name: "linux-arm64", bun: "bun-linux-arm64" },
  { name: "darwin-x64", bun: "bun-darwin-x64" },
  { name: "darwin-arm64", bun: "bun-darwin-arm64" },
  { name: "windows-x64", bun: "bun-windows-x64" },
] as const;

mkdirSync("dist", { recursive: true });

const requested = process.argv.slice(2);
const selected = requested.length ? targets.filter((t) => requested.includes(t.name)) : targets;
if (!selected.length) throw new Error("no supported build targets selected");
const binaries = await buildWireguard(selected.map((t) => t.name));
for (const t of selected) {
  const ext = t.name.startsWith("windows") ? ".exe" : "";
  const out = `dist/reoclo-${t.name}${ext}`;
  console.log(`→ ${t.name}`);
  const result = await Bun.build({
    entrypoints: ["src/index.ts"],
    compile: { target: t.bun, outfile: out },
    minify: true,
    plugins: [embedWireguard(binaries.get(t.name))],
  });
  if (!result.success) throw new AggregateError(result.logs, `could not build ${t.name}`);
}

console.log("\nbuilt", selected.length, "binaries in dist/");
