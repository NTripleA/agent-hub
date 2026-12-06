import type { Metadata, Viewport } from 'next';
import { Inter, JetBrains_Mono } from 'next/font/google';
import type { ReactNode } from 'react';

import { AppShell } from '@/components/AppShell';
import { HubEventsProvider } from '@/lib/events';
import './globals.css';

// next/font downloads these at build time and serves them from this origin: nothing loads from Google at runtime.
const inter = Inter({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-inter', display: 'swap' });
const mono = JetBrains_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-jetbrains', display: 'swap' });

export const metadata: Metadata = {
  title: 'Agent Hub',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
  applicationName: 'Agent Hub',
  // Opened from the Dock or the home screen, it runs in its own window (see manifest.ts).
  appleWebApp: { capable: true, title: 'Agent Hub', statusBarStyle: 'black' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0E0F11',
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${mono.variable}`}>
      <body>
        <HubEventsProvider>
          <AppShell>{children}</AppShell>
        </HubEventsProvider>
      </body>
    </html>
  );
}
