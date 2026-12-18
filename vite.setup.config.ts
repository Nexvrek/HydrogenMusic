import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import path from "path";

// 安装管理器（src-tauri/setup）的前端入口，独立产物目录，不混进主应用的 dist
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  build: {
    outDir: "dist-setup",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        setup: path.resolve(__dirname, "setup.html"),
      },
    },
  },
  css: {
    preprocessorOptions: {
      scss: {
        api: "modern-compiler",
      },
    },
  },
  clearScreen: false,
});
