import type { Metadata, Viewport } from 'next';
import './globals.css';
import { Providers } from '@/components/Providers';
import { PREPAINT_SCRIPT } from '@/lib/prefs';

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
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f4f3ef' },
    { media: '(prefers-color-scheme: dark)', color: '#061720' },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // The script below sets data-* on <html> before React hydrates it.
    <html lang="sr-Latn" suppressHydrationWarning>
      <body className="min-h-screen">
        <script dangerouslySetInnerHTML={{ __html: PREPAINT_SCRIPT }} />
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
