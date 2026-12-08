const { PHASE_PRODUCTION_BUILD } = require('next/constants');

/**
 * NEXT_PUBLIC_API_URL is inlined into the client bundle at build time, so a production build without
 * it would silently call http://localhost:5000 from every user's browser (audit P2-10). `next build`
 * therefore fails unless it is an absolute http(s) URL. Exceptions, for local and isolated test
 * builds only:
 *   - ALLOW_LOCALHOST_API_FALLBACK=true  build anyway with the localhost fallback (prints a warning)
 *   - NODE_ENV set to something other than 'production' (e.g. NODE_ENV=test next build)
 * `next dev` never checks. Vercel Production AND Preview environments must define the variable.
 */
function assertProductionApiUrl(env = process.env) {
  const raw = (env.NEXT_PUBLIC_API_URL || '').trim();
  if (raw) {
    let url = null;
    try { url = new URL(raw); } catch { url = null; }
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      throw new Error(`NEXT_PUBLIC_API_URL must be an absolute http(s) URL such as https://api.spaceautotech.com (got "${raw.slice(0, 100)}").`);
    }
    return { apiUrl: raw, fallback: false };
  }
  if (env.ALLOW_LOCALHOST_API_FALLBACK === 'true' || (env.NODE_ENV && env.NODE_ENV !== 'production')) {
    console.warn('Warning: NEXT_PUBLIC_API_URL is not set: this build calls http://localhost:5000. Local/test use only, never deploy it.');
    return { apiUrl: 'http://localhost:5000', fallback: true };
  }
  throw new Error(
    'NEXT_PUBLIC_API_URL is not set. A production build would call http://localhost:5000 from every browser. ' +
    'Set it (e.g. NEXT_PUBLIC_API_URL=https://api.spaceautotech.com, also for Vercel Preview builds), or for a local/test build only set ALLOW_LOCALHOST_API_FALLBACK=true.'
  );
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,

  // Transpile React Three Fiber packages for proper bundling
  transpilePackages: ['three', '@react-three/fiber', '@react-three/drei'],

  // Allow build to succeed even with TypeScript/ESLint warnings
  typescript: {
    ignoreBuildErrors: false,
  },
  eslint: {
    ignoreDuringBuilds: false,
  },

  // Image optimization
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'lh3.googleusercontent.com',
      },
      {
        protocol: 'https',
        hostname: 'api.spaceautotech.com',
      },
    ],
  },

  // Security headers
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin-allow-popups',
          },
          {
            key: 'Cross-Origin-Embedder-Policy',
            value: 'unsafe-none',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
        ],
      },
      // Nothing may frame the app — except the static Ground Monitoring dashboard below.
      {
        source: '/:path((?!ground-monitoring/).*)',
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
        ],
      },
      // public/ground-monitoring/ is embedded by /scada/ground-monitoring (same-origin iframe
      // only). Keep in sync with vercel.json.
      {
        source: '/ground-monitoring/:path*',
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN',
          },
          {
            key: 'Content-Security-Policy',
            value: "frame-ancestors 'self'",
          },
        ],
      },
    ];
  },
};

// Function form: Next passes the phase, so only `next build` checks the API URL.
module.exports = (phase) => {
  if (phase === PHASE_PRODUCTION_BUILD) assertProductionApiUrl(process.env);
  return nextConfig;
};
module.exports.assertProductionApiUrl = assertProductionApiUrl;
