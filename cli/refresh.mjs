import { transformAsync } from "@babel/core";
import refresh from "react-refresh/babel";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { relative, resolve, posix } from "node:path";
import { init, parse } from "es-module-lexer";

export async function snapshot(output, entry, previous) {
  await init;
  const files = new Map(),
    changed = Object.create(null),
    visiting = new Set();
  function visit(name) {
    if (visiting.has(name)) throw Error(`Circular preview import: ${name}`);
    if (files.has(name)) return;
    const chunk = output[name];
    if (chunk?.type !== "chunk") throw Error(`Missing preview module: ${name}`);
    visiting.add(name);
    const code = chunk.code;
    let item = previous?.files.get(name);
    if (item?.code !== code) {
      const imports = [];
      for (const { s, e, n, d } of parse(code)[0]) {
        if (n === undefined) continue;
        const dep = posix.normalize(posix.join(posix.dirname(name), n));
        imports.push([d === -1 ? s - 1 : s, d === -1 ? e + 1 : e, dep]);
      }
      item = changed[name] = { code, imports };
    }
    for (const [, , dep] of item.imports) visit(dep);
    visiting.delete(name);
    files.set(name, item);
  }
  visit(entry);
  return {
    files,
    delta: {
      entry,
      files: [...files.keys()],
      changed,
      parent: previous?.revision,
    },
  };
}

// Share one renderer and one family registry across successive private Blob imports.
export async function fastRefresh() {
  const require = createRequire(import.meta.url);
  const project = createRequire(resolve("package.json"));
  const names = [
    "react",
    "react-dom",
    "react-dom/client",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
  ];
  names.push("@ha-app-host/react");
  const runtime = await build({
    alias: Object.fromEntries(
      ["react", "react-dom"].map((name) => [
        name,
        project.resolve(name + "/package.json").slice(0, -13),
      ]),
    ),
    stdin: {
      resolveDir: process.cwd(),
      contents: `
      const refresh = require(${JSON.stringify(require.resolve("react-refresh/runtime"))});
      refresh.injectIntoGlobalHook(window);
      module.exports = {refresh, ${names.map((name) => `"${name}":require("${name === "@ha-app-host/react" ? require.resolve("../dist/react.js") : name}")`).join(",")}};
    `,
    },
    define: { "process.env.NODE_ENV": '"development"' },
    format: "iife",
    globalName: "libraries",
    bundle: true,
    minify: true,
    write: false,
  });
  return {
    name: "app-host-fast-refresh",
    enforce: "pre",
    outputOptions(options) {
      const fileName = options.entryFileNames;
      return {
        ...options,
        preserveModules: true,
        inlineDynamicImports: false,
        entryFileNames: (chunk) =>
          chunk.isEntry
            ? typeof fileName === "function"
              ? fileName(chunk)
              : fileName
            : "modules/[name].js",
      };
    },
    resolveId(id) {
      if (id === "app-host:runtime") return "\0app-host-runtime";
      if (names.includes(id)) return "\0preview:" + id;
    },
    // The renderer is already bundled. Keep it out of Rollup's per-edit transforms.
    generateBundle(_, output) {
      for (const chunk of Object.values(output)) {
        if (
          chunk.type === "chunk" &&
          chunk.facadeModuleId === "\0app-host-runtime"
        )
          chunk.code = runtime.outputFiles[0].text + "\n" + chunk.code;
      }
    },
    load(id) {
      if (id === "\0app-host-runtime")
        return `
        export const libs=libraries;
        export const {register,createSignatureFunctionForTransform:sig,performReactRefresh:appHostRefresh}=libs.refresh;
      `;
      if (id.startsWith("\0preview:"))
        return {
          code: `import {libs} from "app-host:runtime";export default libs[${JSON.stringify(id.slice(9))}];`,
          syntheticNamedExports: true,
        };
    },
    async transform(source, id) {
      if (
        !/\.[jt]sx?$/.test(id) ||
        id.includes("node_modules") ||
        id.startsWith("\0")
      )
        return;
      const result = await transformAsync(source, {
        filename: id,
        babelrc: false,
        configFile: false,
        parserOpts: {
          plugins: ["typescript", ...(id.endsWith("x") ? ["jsx"] : [])],
        },
        plugins: [[refresh, { skipEnvCheck: true }]],
      });
      const prefix = JSON.stringify(relative(process.cwd(), id) + " ");
      const code = result.code
        .replaceAll("$RefreshReg$(", `__appHostRegister(${prefix},`)
        .replaceAll("$RefreshSig$(", "__appHostSig(");
      return `
        import {register as __register,sig as __appHostSig} from "app-host:runtime";
        ${this.getModuleInfo(id)?.isEntry ? 'export {appHostRefresh} from "app-host:runtime";' : ""}
        const __appHostRegister=(prefix,type,id)=>__register(type,prefix+id);
        ${code}
      `;
    },
  };
}
