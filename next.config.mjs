/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  // mupdf (used to merge Kami writing into PDFs) loads a .wasm file, so keep it out of the bundle
  serverExternalPackages: ['mupdf'],
  outputFileTracingIncludes: { '/api/**': ['./node_modules/mupdf/dist/*.wasm'] },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-DNS-Prefetch-Control', value: 'on' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'origin-when-cross-origin' },
          { key: 'Access-Control-Allow-Origin', value: 'https://smartgrader.app' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' }
        ],
      },
    ];
  },
};

export default nextConfig;
