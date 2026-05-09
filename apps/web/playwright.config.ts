import { defineConfig, devices } from "@playwright/test";

// Playwright config for markview-brain v2 e2e tests.
// All tests need a real WebGPU adapter — they exercise the WGSL kernels.
// Chromium 121+ ships WebGPU enabled by default; we pass --enable-unsafe-webgpu
// as a belt-and-suspenders for older binaries.

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results",
  fullyParallel: false, // GPU is shared; serialize so timing measurements stay clean
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: process.env.CI ? "github" : "list",
  timeout: 60_000,
  expect: { timeout: 15_000 },

  use: {
    baseURL: "http://localhost:5173",
    trace: "on-first-retry",
    launchOptions: {
      args: [
        "--enable-unsafe-webgpu",
        "--enable-features=Vulkan,UseSkiaRenderer",
      ],
    },
  },

  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], channel: "chromium" },
    },
  ],

  webServer: {
    command: "bun run dev",
    url: "http://localhost:5173/",
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
