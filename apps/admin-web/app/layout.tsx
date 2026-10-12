import type { Metadata } from 'next';
import './globals.css';
import { Providers } from '@/components/Providers';
import ThemeScript from './theme-script';

export const metadata: Metadata = {
  title: 'Centralni admin',
  description: 'Administracija licenciranja',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // suppressHydrationWarning: ThemeScript sets the theme class on <html> before React hydrates.
    <html lang="sr-Latn" suppressHydrationWarning>
      <head>
        <ThemeScript />
      </head>
      <body className="min-h-screen bg-gray-50 dark:bg-gray-900">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
