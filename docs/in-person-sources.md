# In person event sources and their terms (#727)

The In person tab takes events from four kinds of source. A pasted link or a
hand entry always works. Every other source goes through the same match, so
the same event from two places stays one row.

| Source | Code | How it gets the data |
| --- | --- | --- |
| Pasted link or hand entry | `addInPersonEvent` | The owner types what the page says. |
| Calendar invites and confirmation mail | `recordNetworkingMail` (inbox sweep) | The mail the sweep already reads. |
| Community calendar feeds (`.ics`) | `parseCalendarFeed` + `importEvents`, MCP `import_events` format `ics` | The owner or an agent passes in the feed's text. gigradar does not fetch it. |
| Event pages (schema.org `Event` JSON-LD) | `parseEventPage` + `importEvents`, MCP `import_events` format `page` | HTML from a page the owner's own signed-in tab already shows. gigradar does not fetch it. |

The feed and page parsers are tested on invented fixtures in
`src/lib/in-person/__tests__/fixtures/`.

## Rules every source follows

- gigradar fetches nothing from these sites. No crawler, no headless browser,
  no stored site session.
- Nothing is signed up for, paid for or sent. Paid events are marked
  (`paid: true`), never booked.
- An event needs a date and a place. Without both, it goes to **Check this**.
  An online-only event gets a note saying so.
- Re-importing changes nothing. A known event only has its empty details
  filled in, and the owner's own edits are never overwritten.

## Career fairs and hiring events (#461, PANT-3983)

Career fairs use the same sources and rules, stored with kind `career-fair`:

- **Telling a fair apart.** It is a fair when its title names one (for example
  "career fair", "job fair", "hiring expo", "hiring event" or "hiring blitz"),
  or when a feed's `CATEGORIES` or a page's `keywords` say so. A pasted
  `event` whose title names a fair becomes a `career-fair`. A row never goes
  back from `career-fair` to `event`.
- **Mail.** Fair mail is read from the subject only. It counts when it has a
  calendar invite or does not come from a mailing list, because marketing mail
  is not an event.
- **Coordinates.** A feed's `GEO:lat;lng` and a page's `location.geo` are
  stored with the event. Distance is measured from `profile.homeBase`.
- **Radius.** The radius is `inPerson.radiusMiles` when set. Otherwise it is
  the widest `groups[].needs.radiusMiles`. An event measured beyond it is
  listed under Elsewhere, not as coming up. An event without coordinates
  falls back to the area and travel-city words, and the tab says "distance
  unknown".
- **Employers.** Organizations a page lists as `performer`, `sponsor`,
  `attendee` or `funder` are stored as the fair's employers. The same fair
  from two sources keeps one list. Each employer links to stored openings
  from the same company (matched by the apply dedupe's company key) that are
  not remote, ignored, archived or no longer listed. The gig store keeps no
  coordinates, so openings are not checked against the radius; their location
  text is shown instead.
- Nothing signs up for or pays for a fair. The tab shows the sign-up link and
  the cost, and the owner acts.

## Terms check

Checked on 2026-12-28. Some pages could not be read from here, and the table
says which. **The owner should read each site's current terms before turning
on anything beyond pasting.** This section is not legal advice.

| Site | What was checked | What it says | What gigradar does |
| --- | --- | --- | --- |
| **Luma** (luma.com) | Terms page read directly ([luma.com/terms](https://luma.com/terms)). Help: [iCal syncing](https://help.luma.com/p/ical-syncing). API: [calendar list-events](https://docs.lu.ma/reference/calendar-list-events). | Terms: "you must not access the Service by any means other than our publicly supported interfaces." Luma offers an **Add iCal Subscription** feed for each calendar and city page, and an API keyed to calendars you manage. | Use the calendar's or city's iCal feed with `import_events` format `ics`. A page the owner has open can also be pasted. No scraping. |
| **Meetup** (meetup.com) | Terms page returned **403**, so it was not read directly. Search results show separate [API license terms](https://help.meetup.com/hc/en-us/articles/360028705532) on top of the Terms of Service, with API access tied to registration and a Meetup Pro subscription. | **Not verified yet:** the exact scraping and automation wording. Group calendars have had an `/events/ical/` feed; reports say it can need a login. | Use a group's iCal feed if the owner can open it, or paste a page the owner has open (Meetup pages carry `Event` JSON-LD). No API adapter until the owner confirms Pro access and the API terms. |
| **Eventbrite** (eventbrite.com) | Terms page returned **403**, so it was not read directly. Search results show a section of the Terms of Service titled "Scraping or Commercial Use of Site Content is Prohibited", and [API Terms of Use](https://www.eventbrite.com/support/articleredirect?anum=8483). | **Not verified yet:** the full text of that section. The API terms (from search snippets) limit storing Site Content about a user's past events without that user's permission, and bar commercial use. | Paste a page the owner has open (`Event` JSON-LD), or a confirmation mail picked up by the inbox sweep. No crawling. An official API adapter would need an API key the owner registers and a reading of the API terms first. |

## Not built yet

- Official API adapters (Luma API, Meetup API, Eventbrite API). Each needs
  the owner's key and the terms check above to be confirmed.
- Subscribing to a feed URL on a schedule. Today the feed text is passed in.
  A scheduled fetch should only cover feeds the owner names in settings, and
  should keep the same rules.
