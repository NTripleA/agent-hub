import path from 'node:path';

import type { NextConfig } from 'next';

/**
 * Production: a static export (`out/`) that hub-helper serves on its own
 * origin (BUILD-PLAN.md section 1, "Hosting the UI"). Development: `next dev`
 * on :3000 proxies `/api/*` to hub-helper on :3100; the event socket connects
 * to :3100 directly (add http://localhost:3000 to HUB_ALLOWED_ORIGINS).
 */
const isDev = process.env.NODE_ENV === 'development';
const hub = process.env.HUB_HELPER_URL ?? 'http://127.0.0.1:3100';

const config: NextConfig = {
  reactStrictMode: true,
  trailingSlash: true,
  poweredByHeader: false,
  images: { unoptimized: true },
  // The repo root: hub-ui imports the API types from services/hub-helper/src/contract.ts.
  turbopack: { root: path.resolve(import.meta.dirname, '..', '..') },
  ...(isDev
    ? { rewrites: async () => [{ source: '/api/:path*', destination: `${hub}/api/:path*` }] }
    : { output: 'export' as const }),
};

export default config;
