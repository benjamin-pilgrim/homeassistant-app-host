import { transformAsync } from "@babel/core";
import refresh from "react-refresh/babel";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { relative, resolve } from "node:path";

// Share one renderer and one family registry across successive private Blob imports.
export async function fastRefresh(session) {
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
    resolveId(id) {
      if (names.includes(id)) return "\0preview:" + id;
    },
    load(id) {
      if (id.startsWith("\0preview:"))
        return {
          code: `export default __appHostLibs[${JSON.stringify(id.slice(9))}];`,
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
      return result.code
        .replaceAll("$RefreshReg$(", `__appHostRegister(${prefix},`)
        .replaceAll("$RefreshSig$(", "__appHostSig(");
    },
    renderChunk(code, chunk) {
      if (!chunk.isEntry) return;
      return `
        const key=Symbol.for("app-host:${session}");
        const __appHostLibs=window[key] ??= (()=>{${runtime.outputFiles[0].text}
          return libraries;})();
        const {register,createSignatureFunctionForTransform:__appHostSig,performReactRefresh:appHostRefresh}=__appHostLibs.refresh;
        const registrations=[];
        const __appHostRegister=(prefix,type,id)=>registrations.push([type,prefix+id]);
        ${code}
        for(const pair of registrations) register(...pair);
        export {appHostRefresh};
      `;
    },
  };
}
