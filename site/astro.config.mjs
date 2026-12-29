// gigradar docs + process site. Served from GitHub Pages at
// https://mdostal.github.io/gigradar/docs/ (the landing page stays at
// /gigradar/; scripts/assemble.mjs puts both into one Pages artifact).
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

export default defineConfig({
  site: "https://mdostal.github.io",
  base: "/gigradar/docs",
  trailingSlash: "always",
  integrations: [
    starlight({
      title: "gigradar",
      description: "Usage docs and the design story for gigradar.",
      logo: { src: "../docs/favicon.svg", alt: "gigradar" },
      favicon: "/repo/docs/favicon.svg",
      customCss: ["./src/styles/brand.css"],
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/mdostal/gigradar" }],
      lastUpdated: false,
      pagination: true,
      sidebar: [
        { label: "Getting started", items: [{ autogenerate: { directory: "start" } }] },
        { label: "Set up and connect", items: [{ autogenerate: { directory: "setup" } }] },
        { label: "Guides", items: [{ autogenerate: { directory: "guides" } }] },
        {
          label: "Process and design",
          items: [
            { label: "Overview", link: "/design/" },
            { slug: "design/architecture" },
            { slug: "design/glossary" },
            { slug: "design/next-gen-ui" },
            { slug: "design/m7-ui-review" },
            { label: "Design notes", collapsed: true, items: [{ autogenerate: { directory: "design/notes" } }] },
            { label: "Design records", collapsed: true, items: [{ autogenerate: { directory: "design/records" } }] },
          ],
        },
      ],
    }),
  ],
});
