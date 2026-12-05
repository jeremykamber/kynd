import type { Metadata, Viewport } from 'next';
import { Geist, Geist_Mono } from 'next/font/google';
import './globals.css';
import Script from 'next/script';
import { Toaster } from 'sonner';
import { ToasterProvider } from '@/components/custom/ToasterProvider';
import { FloatingAnalysisButton } from '@/components/custom/FloatingAnalysisButton';

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
});

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
});

export const metadata: Metadata = {
  title: 'Kynd',
  description: 'AI-driven persona generation and analysis.',
};

/**
 * The interface is dark-only, so the status bar and browser chrome take the
 * background colour. `#090a0e` is oklch(0.145 0.008 265) — the app background —
 * not the brand blue, so the bar reads as part of the page on a phone.
 */
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#090a0e',
};

/**
 * Root layout: every route renders inside it. Owns the font variables, the
 * forced dark theme, and the global toast / floating-analysis-button overlays.
 */
export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning className="dark">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased min-h-screen bg-background text-foreground font-sans selection:bg-primary/20 selection:text-primary`}
      >
        {children}
        <Script
          type="module"
          src="https://static.cloudflareinsights.com/beacon.min.js"
          data-cf-beacon='{"token": "248113f4f5094418bd7d88a3c576b8a2"}'
          strategy="afterInteractive"
        />
        <Toaster
          position="bottom-right"
          expand
          visibleToasts={8}
          closeButton
          theme="dark"
        />
        <ToasterProvider />
        <FloatingAnalysisButton />
      </body>
    </html>
  );
}
