import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'FogSight',
  description:
    'Real-time on-device fog and low-light camera enhancement. HDR capture, WebGL2 pipeline, nothing uploaded. Built by Abhit Tomar.',
  authors: [{ name: 'Abhit Tomar', url: 'https://instagram.com/imtomar09' }],
  creator: 'Abhit Tomar',
  manifest: 'manifest.webmanifest',
  appleWebApp: { capable: true, title: 'FogSight', statusBarStyle: 'black-translucent' },
  icons: { icon: 'icon.svg', apple: 'icon.svg' }
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  userScalable: false,
  themeColor: '#000000'
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
