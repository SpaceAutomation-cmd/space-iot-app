import { Inter as FontSans } from 'next/font/google';
import type { Metadata, Viewport } from 'next';
import './globals.css';
import { Providers } from '@/components/Providers';
import { LenisProvider } from '@/lib/smoothScroll';

const fontSans = FontSans({
  subsets: ['latin'],
  variable: '--font-sans',
});

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || 'https://iot.spaceautotech.com'),
  title: {
    default: 'SpaceIoT | Industrial IoT Monitoring Platform',
    template: '%s | SpaceIoT',
  },
  description:
    'SpaceIoT is an industrial IoT platform for telemetry, SCADA monitoring, alerts, role-based access control, and operational reporting.',
  applicationName: 'SpaceIoT',
  // Installable app (PWA): public/manifest.webmanifest, public/sw.js, components/PwaManager.tsx.
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    title: 'SpaceIoT',
    statusBarStyle: 'black-translucent',
  },
  icons: {
    icon: [
      { url: '/icon.png', type: 'image/png', sizes: 'any' },
      { url: '/icons/icon-192.png', type: 'image/png', sizes: '192x192' },
      { url: '/icons/icon-512.png', type: 'image/png', sizes: '512x512' },
    ],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  formatDetection: { telephone: false },
  keywords: [
    'industrial iot',
    'scada monitoring',
    'iot dashboard',
    'mqtt platform',
    'device telemetry',
    'role based access control',
  ],
  robots: {
    index: true,
    follow: true,
  },
  openGraph: {
    title: 'SpaceIoT | Industrial IoT Monitoring Platform',
    description:
      'Monitor devices, view telemetry, manage alarms, and operate industrial workflows in one platform.',
    url: '/',
    siteName: 'SpaceIoT',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'SpaceIoT | Industrial IoT Monitoring Platform',
    description:
      'Industrial IoT monitoring, SCADA workflows, real-time alerts, and reporting.',
  },
};

/** viewport-fit=cover: the installed app draws under the notch / home indicator; globals.css pads the safe areas. */
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0f172a',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className={`${fontSans.variable} font-sans antialiased`}>
        <Providers>
          {/* Temporarily disabled Lenis to debug scrolling issues */}
          {/* <LenisProvider> */}
            {children}
          {/* </LenisProvider> */}
        </Providers>
      </body>
    </html>
  );
}
