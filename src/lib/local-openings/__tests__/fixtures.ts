// Invented local employers for the local-openings tests (PANT-3982). Every
// name, town, ZIP, address, email and phone number is made up; every domain
// is under the reserved `.example` TLD. The home base "Larkfield" sits at
// 40,-83; one degree of latitude is about 69.1 miles.
export const HOME = { city: "Larkfield", zip: "00011", lat: 40, lng: -83 };

const ld = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

/** A diner ~10 mi north of Larkfield: two postings with pages of their own, one without. */
export const DINER_URL = "https://careers.tallowbrook-diner.example/jobs";
const DINER_PLACE = {
  "@type": "Place",
  address: { "@type": "PostalAddress", streetAddress: "14 Mill Street", addressLocality: "Brookmere", addressRegion: "ZZ", postalCode: "00012" },
  geo: { "@type": "GeoCoordinates", latitude: 40.145, longitude: -83 },
};
export const DINER_HTML = page("Jobs at Tallowbrook Diner", [
  ld({
    "@context": "https://schema.org",
    "@type": "Restaurant",
    name: "Tallowbrook Diner",
    telephone: "+1 555 010 0199",
    openingHours: ["Mo-Su 07:00-21:00"],
  }),
  ld({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "JobPosting",
        title: "Line Cook",
        url: "https://careers.tallowbrook-diner.example/jobs/line-cook",
        description: "<p>Grill and prep for breakfast and lunch.</p><p>Walk-ins welcome, or apply online.</p>",
        hiringOrganization: { "@type": "Organization", name: "Tallowbrook Diner" },
        applicationContact: { "@type": "ContactPoint", email: "hiring@tallowbrook-diner.example", contactType: "Hiring manager" },
        jobLocation: DINER_PLACE,
        baseSalary: { "@type": "MonetaryAmount", currency: "USD", value: { "@type": "QuantitativeValue", minValue: 18, maxValue: 21, unitText: "HOUR" } },
        employmentType: "PART_TIME",
        datePosted: "2026-12-20",
      },
      {
        "@type": "JobPosting",
        title: "Server",
        url: "/jobs/server",
        description: "Evening shifts.",
        hiringOrganization: { "@type": "Organization", name: "Tallowbrook Diner" },
        jobLocation: DINER_PLACE,
        potentialAction: { "@type": "ApplyAction", target: { "@type": "EntryPoint", urlTemplate: "https://apply.tallowbrook-diner.example/server" } },
      },
      {
        "@type": "JobPosting",
        title: "Dishwasher",
        description: "Weekends.",
        hiringOrganization: { "@type": "Organization", name: "Tallowbrook Diner" },
        jobLocation: DINER_PLACE,
      },
    ],
  }),
  "<h1>Join our crew</h1>",
].join(""));

/** A hardware store ~35 mi south of Larkfield, beyond a 25 mi radius. No contact published. */
export const HARDWARE_URL = "https://jobs.quillton-hardware.example/careers";
export const HARDWARE_HTML = page("Careers", ld({
  "@context": "https://schema.org",
  "@type": "JobPosting",
  title: "Cashier",
  url: "https://jobs.quillton-hardware.example/careers/cashier",
  description: "Run the register and help customers find parts.",
  hiringOrganization: { "@type": "Organization", name: "Quillton Hardware" },
  jobLocation: {
    "@type": "Place",
    address: { "@type": "PostalAddress", streetAddress: "301 Ferrous Avenue", addressLocality: "Quillton", addressRegion: "ZZ", postalCode: "00019" },
    geo: { "@type": "GeoCoordinates", latitude: 39.494, longitude: -83 },
  },
}));

/** A tutoring office whose careers page publishes no posting data. */
export const TUTORING_URL = "https://www.marrowgate-tutoring.example/work-with-us";
export const TUTORING_HTML = page("Work with us", "<h1>We're hiring tutors</h1><p>Send us a note.</p>");

/** A clinic whose robots.txt closes its openings page to every crawler. */
export const CLINIC_URL = "https://staff.fernhill-clinic.example/openings";
export const CLINIC_ROBOTS = "User-agent: *\nDisallow: /openings\n";

/** A remote posting from a small business: no walk-in, whatever the address. */
export const REMOTE_URL = "https://hiring.oakrill-books.example/remote-bookkeeper";
export const REMOTE_HTML = page("Remote bookkeeper", ld({
  "@context": "https://schema.org",
  "@type": "JobPosting",
  title: "Bookkeeper",
  description: "Stop by our shop to say hi, but this is remote work.",
  jobLocationType: "TELECOMMUTE",
  hiringOrganization: { "@type": "Organization", name: "Oakrill Books", email: "jobs@oakrill-books.example" },
  jobLocation: { "@type": "Place", address: { "@type": "PostalAddress", streetAddress: "8 Lantern Row", addressLocality: "Larkfield", addressRegion: "ZZ" } },
}));

type Reply = { status: number; body: string };

/** A stand-in for fetch over the invented sites. Unknown URLs answer 404. Every requested URL is recorded. */
export function fakeWeb(routes: Record<string, Reply>): { fetch: (url: string) => Promise<Response>; requested: string[] } {
  const requested: string[] = [];
  return {
    requested,
    fetch: async (url: string) => {
      requested.push(url);
      const reply = routes[url] ?? { status: 404, body: "not found" };
      return new Response(reply.body, { status: reply.status });
    },
  };
}

export const ALLOW_ALL = { status: 200, body: "User-agent: *\nAllow: /\n" };
