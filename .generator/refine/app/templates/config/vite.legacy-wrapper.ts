import { defineConfig, mergeConfig, type UserConfigExport } from "vite";
import legacy from "./vite.config.legacy";
import custom from "./vite.config.custom";

export default defineConfig(async (env) => {
  const base = legacy as UserConfigExport;
  return mergeConfig(await (typeof base === "function" ? base(env) : base), custom);
});
