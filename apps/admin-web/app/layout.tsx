import type { Metadata, Viewport } from 'next';
import './globals.css';
import { Providers } from '@/components/Providers';
import ThemeScript from './theme-script';

export const metadata: Metadata = {
  title: 'Centralni admin',
  description: 'Administracija licenciranja',
};

// viewport-fit=cover lets the page reach under a notch / home indicator, which is what makes the shell's
// env(safe-area-inset-*) padding non-zero on such phones. On a desktop the insets are 0 and max(12px, env()) is 12px.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning: ThemeScript sets the theme class on <html> before React hydrates.
    <html lang="sr-Latn" suppressHydrationWarning>
      <head>
        <ThemeScript />
      </head>
      <body className="min-h-screen">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
