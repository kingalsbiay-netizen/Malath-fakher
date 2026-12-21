import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  experimental: { workerThreads: true },
  typescript: { ignoreBuildErrors: true },
  // تصدير ثابت للرفع على الاستضافات
  output: process.env.NEXT_OUTPUT === 'export' ? 'export' : undefined,
  trailingSlash: process.env.NEXT_OUTPUT === 'export' ? true : undefined,
  images: { unoptimized: true },
  async rewrites() {
    if (process.env.NEXT_OUTPUT === 'export') return [];
    const api = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
    return [{ source: '/api/v1/:path*', destination: `${api}/api/v1/:path*` }];
  },
};

export default nextConfig;
