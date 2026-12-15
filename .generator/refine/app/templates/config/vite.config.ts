import { defineConfig, mergeConfig } from "vite";
import generated from "./vite.config.generated";
import custom from "./vite.config.custom";

export default defineConfig(mergeConfig(generated, custom));
