const path = require("path");

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // This folder is the project root; without this, Next.js may pick up a
  // package-lock.json further up (e.g. in the home folder) as the root.
  outputFileTracingRoot: path.join(__dirname),
};

module.exports = nextConfig;
