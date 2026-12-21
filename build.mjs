import { copyFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";

await build({
  entryPoints: ["src/main.ts"], outfile: "dist/main.mjs",
  platform: "node", target: "node24", format: "esm", bundle: true,
  logLevel: "info",
});
// 宿主校验整个安装目录，不能带指向外部协议仓的 node_modules 软链。
await mkdir("package/dist", { recursive: true });
await copyFile("tenon-plugin.json", "package/tenon-plugin.json");
await copyFile("dist/main.mjs", "package/dist/main.mjs");
