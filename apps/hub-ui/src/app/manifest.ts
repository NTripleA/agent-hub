import type { MetadataRoute } from 'next';

// Served as /manifest.webmanifest. With it (and apple-icon.png), Safari's
// File → Add to Dock on the Mac and Add to Home Screen on the phone open the hub
// in its own window with the Agent Hub icon, without browser controls.
export const dynamic = 'force-static';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Agent Hub',
    short_name: 'Agent Hub',
    description: 'Your Claude and Codex chats, boards, inbox and Dot.',
    id: '/',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#0E0F11',
    theme_color: '#0E0F11',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
