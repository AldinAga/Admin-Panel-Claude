// Content-Security-Policy for an operator-facing admin surface. Next's App Router
// emits inline <script> tags for the RSC payload that hydration depends on, so
// 'unsafe-inline' stays until a per-request nonce is introduced; everything else
// is locked to the own origin. API traffic is same-origin too (the BFF under /api).
const isDev = process.env.NODE_ENV !== 'production';

const contentSecurityPolicy = [
  "default-src 'self'",
  // 'unsafe-eval' is dev-only (React refresh / HMR).
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  // data: is needed for the QR code of the TOTP enrolment (later task).
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${isDev ? ' ws: wss:' : ''}`,
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Permissions-Policy',
    value: 'geolocation=(), camera=(), microphone=(), payment=(), usb=(), serial=(), bluetooth=()',
  },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The admin does not use next/image and ships no images to optimize. GHSA-2464-fhr4-w9xw (Image Optimizer RCE, fixed in 15.5.28):
  // with no optimizer in use there is nothing for /_next/image to process, and SVG stays off (dangerouslyAllowSVG is not set).
  images: { unoptimized: true },
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

module.exports = nextConfig;
