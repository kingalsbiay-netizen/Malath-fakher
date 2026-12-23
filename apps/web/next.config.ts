import type { NextConfig } from 'next';

if (process.env.VERCEL === '1' && !process.env.NEXT_PUBLIC_API_URL) {
  throw new Error('NEXT_PUBLIC_API_URL must be set for Vercel deployments');
}

// عنوان خادم API: يُطبَّع بحذف أي / في النهاية (مثال: https://malaz-api.vercel.app)
const API_ORIGIN = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000').replace(/\/+$/, '');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  experimental: { workerThreads: true },
  // تصدير ثابت للرفع على الاستضافات
  output: process.env.NEXT_OUTPUT === 'export' ? 'export' : undefined,
  trailingSlash: process.env.NEXT_OUTPUT === 'export' ? true : undefined,
  images: { unoptimized: true },
  async rewrites() {
    if (process.env.NEXT_OUTPUT === 'export') return [];
    return [{ source: '/api/v1/:path*', destination: `${API_ORIGIN}/api/v1/:path*` }];
  },
};

export default nextConfig;
