import type { MetadataRoute } from "next";

/** Manifest PWA: rende uSocial installabile da Chrome/Edge/Android e iOS. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "uSocial — Social Publisher AI",
    short_name: "uSocial",
    description: "Scrivi una volta, pubblica ovunque.",
    start_url: "/",
    display: "standalone",
    background_color: "#030712",
    theme_color: "#4f46e5",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
