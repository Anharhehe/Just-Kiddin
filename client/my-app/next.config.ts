import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  turbopack: {
    root: __dirname,
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "ddfkyqdxztdkbqoevnlx.supabase.co",
        pathname: "/storage/v1/object/public/**",
      },
      {
        protocol: "https",
        hostname: "pub-46e49ea96bd0473d9df4e3ba47d86176.r2.dev",
      },
    ],
  },
};

export default nextConfig;
