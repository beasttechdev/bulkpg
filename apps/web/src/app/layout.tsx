import type { Metadata } from 'next';
import './globals.css';

const brand = process.env.NEXT_PUBLIC_APP_BRAND_NAME ?? 'PayOrch';

export const metadata: Metadata = {
  title: `${brand} — Payment Orchestration Platform`,
  description:
    'Multi-tenant, technology-only payment orchestration SaaS with backward-compatible PayIN API.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-slate-50 text-slate-900">{children}</body>
    </html>
  );
}
