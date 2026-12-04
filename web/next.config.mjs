const API = process.env.API_URL || "http://127.0.0.1:8787";

/** @type {import('next').NextConfig} */
const nextConfig = {
  async rewrites() {
    return [
      { source: "/api/:path*", destination: `${API}/api/:path*` },
      { source: "/office-view", destination: `${API}/` },
      { source: "/office-view/:path*", destination: `${API}/:path*` },
    ];
  },
};

export default nextConfig;