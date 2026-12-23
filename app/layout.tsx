import type { Metadata, Viewport } from 'next';
import '@fontsource-variable/overpass';
import './globals.css';

const base = process.env.NEXT_PUBLIC_BASE_PATH || '';

export const metadata: Metadata = {
  title: 'FogClear: see the road through fog',
  description: 'Point your phone at a foggy road and see lane lines, cars and signs come back. Runs in the browser, nothing uploaded. Made by Abhit Tomar.',
  authors: [{ name: 'Abhit Tomar', url: 'https://instagram.com/imtomar09' }],
  creator: 'Abhit Tomar',
  applicationName: 'FogClear',
  manifest: `${base}/manifest.webmanifest`,
  icons: { icon: `${base}/icon.svg`, apple: `${base}/icon-180.png` },
  appleWebApp: { capable: true, title: 'FogClear', statusBarStyle: 'black-translucent' },
  openGraph: { title: 'FogClear', description: 'See the road through fog with your phone camera.', images: [`${base}/sample-clear.jpg`] }
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#151d22',
  colorScheme: 'dark'
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
