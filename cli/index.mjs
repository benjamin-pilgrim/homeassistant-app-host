#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { connect } from "./auth.mjs";
import { randomUUID } from "node:crypto";
import { fastRefresh, snapshot } from "./refresh.mjs";

const help = `app-host dev | deploy | list
  dev      Preview React edits on a temporary dashboard (--in-place for appHost.path)
  deploy   Build once and publish
  list     Show installed apps and revisions
Use HA_URL or package.json appHost.url. Sign in via the printed link
or set HA_TOKEN for unattended deployment. Requires App Host >=0.4.0.`;

function collect(output, dev) {
  const apps = new Map();
  const used = new Set();
  function add(id, file, manifest) {
    if (!/^[a-z][a-z0-9_-]{0,62}$/.test(id) || apps.has(id))
      throw Error(`Invalid or duplicate app id: ${id}`);
    const chunk = output[file];
    if (
      !chunk ||
      (chunk.type !== "chunk" && typeof chunk.source === "undefined")
    )
      throw Error(`Missing bundle ${file}`);
    if (dev) {
      apps.set(id, { file, manifest });
      used.add(file);
      return;
    }
    if (chunk.imports?.length || chunk.dynamicImports?.length)
      throw Error(`Bundle ${file} must be self-contained`);
    const code =
      chunk.type === "chunk"
        ? chunk.code
        : Buffer.from(chunk.source).toString("utf8");
    const check = spawnSync(
      process.execPath,
      ["--input-type=module", "--check"],
      { input: code, encoding: "utf8" },
    );
    if (check.status !== 0)
      throw Error(
        `Invalid JavaScript in ${file}: ${check.stderr?.slice(-350)}`,
      );
    apps.set(id, { code, manifest });
    used.add(file);
  }
  for (const [file, item] of Object.entries(output)) {
    if (/^(?:[^/]+\/)?app\.json$/.test(file)) {
      const manifest = JSON.parse(Buffer.from(item.source).toString("utf8"));
      const folder = file.slice(0, -"app.json".length);
      const id = folder ? folder.slice(0, -1) : manifest.id;
      if (!id || (manifest.id && manifest.id !== id))
        throw Error(`Check id in ${file}`);
      add(id, folder + (manifest.entrypoint ?? "index.js"), manifest);
      used.add(file);
    } else if (/^cards\/[^/]+\.js$/.test(file)) {
      add(file.slice(6, -3), file, null);
    }
  }
  const extra = Object.keys(output).filter(
    (k) =>
      !used.has(k) &&
      !k.endsWith(".map") &&
      !(dev && output[k].type === "chunk"),
  );
  if (extra.length)
    throw Error(
      `Unmapped Vite output: ${extra.join(", ")}. Emit <id>/app.json and a standalone bundle or cards/<id>.js.`,
    );
  if (!apps.size) throw Error("No App Host bundles found");
  return apps;
}

async function main() {
  const cmd = process.argv[2];
  if (!["dev", "deploy", "list"].includes(cmd)) {
    console.log(help);
    if (cmd && !["-h", "--help"].includes(cmd)) process.exitCode = 1;
    return;
  }
  const pkg = resolve("package.json");
  const config = JSON.parse(readFileSync(pkg, "utf8")).appHost ?? {};
  const session = await connect(process.env.HA_URL || config.url);
  let watcher;
  const active = new Map();
  const snapshots = new Map();
  const dev = cmd === "dev";
  const sessionId = randomUUID();
  let heartbeat;
  try {
    const catalog = await session.request("apps");
    if (cmd === "list") {
      for (const item of catalog)
        console.log(`${item.id}  ${item.revision.slice(0, 12)}  ${item.name}`);
      return;
    }
    const revisions = new Map(
      catalog.filter((a) => !a.preview).map((a) => [a.id, a.revision]),
    );
    if (dev && process.argv.includes("--in-place") && !config.path)
      throw Error("Set appHost.path to the production dashboard path");
    const vite = await import(
      pathToFileURL(createRequire(pkg).resolve("vite")).href
    );
    const publish = {
      name: "app-host-publish",
      enforce: "post",
      async writeBundle(_, output) {
        if (!dev && config.typecheck) {
          const compiler = createRequire(pkg).resolve("typescript/bin/tsc");
          const result = spawnSync(process.execPath, [compiler, "--noEmit"], {
            stdio: "inherit",
          });
          if (result.status !== 0)
            throw Error("Type check failed; deployment skipped");
        }
        for (const [id, app] of collect(output, dev)) {
          if (dev) {
            if (!app.manifest) continue;
            const path = `preview/${id}`;
            const fields = { session: sessionId, revision: revisions.get(id) };
            const preview = {
              element: app.manifest.element ?? app.manifest.cards?.[0]?.element,
              ...config.preview,
              inPlace: process.argv.includes("--in-place"),
            };
            if (preview.inPlace && !revisions.has(id))
              throw Error(`Install ${id} first or use the isolated preview`);
            const { files, delta } = await snapshot(
              output,
              app.file,
              snapshots.get(id),
            );
            const result = await session.request(path, {
              ...fields,
              delta,
              preview,
            });
            snapshots.set(id, { files, revision: result.revision });
            console.log(
              `[App Host] ${Object.keys(delta.changed).join(", ")} (${Buffer.byteLength(JSON.stringify(delta))} bytes)`,
            );
            active.set(path, fields);
            if (!result.path)
              throw Error("Upgrade App Host to 0.4.0 for module updates");
            const url = new URL(process.env.HA_URL || config.url);
            url.pathname = "/" + result.path;
            if (preview.inPlace) {
              url.pathname = config.path;
              url.searchParams.set("app-preview", result.path);
            }
            console.log(`[App Host] ${url}`);
            console.log(`[App Host] Fast Refresh: ${id}`);
            continue;
          }
          const result = await session.request(`deploy/${id}`, {
            ...app,
            revision: revisions.get(id) ?? null,
          });
          revisions.set(id, result.revision);
          console.log(
            `[App Host] ${id} ${result.changed ? "deployed" : "unchanged"} ${result.revision.slice(0, 12)}${result.changed && !app.manifest ? " (refresh to update legacy cards)" : ""}`,
          );
        }
      },
    };
    if (dev)
      heartbeat = setInterval(() => {
        for (const [path, fields] of active)
          session.request(path, fields).catch((e) => console.error(e.message));
      }, 30000);
    const result = await vite.build({
      plugins: dev ? [await fastRefresh(), publish] : [publish],
      build: dev
        ? { watch: {}, outDir: "dist-preview", minify: "esbuild" }
        : { watch: null },
    });
    if (!dev) return;
    watcher = result;
    watcher.on("event", (event) => {
      if (event.code === "ERROR") {
        console.error("[App Host]", event.error.message);
        for (const [path, fields] of active)
          session
            .request(path, { ...fields, error: event.error.message })
            .catch((e) => console.error(e.message));
      }
    });
    await new Promise((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
  } finally {
    clearInterval(heartbeat);
    await watcher?.close();
    for (const [path, fields] of active)
      await session
        .request(path, { ...fields, stop: true })
        .catch((e) => console.error(e.message));
    await session.close();
  }
}

main().catch((error) => {
  console.error(`[App Host] ${error.message}`);
  process.exitCode = 1;
});
