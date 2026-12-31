# Two for today: Ariadne passes (PANT-4817)

Page `/two`, served from a production build with made-up data on a local
port. Each pass ran `crawl`, `contrast` (light and dark), `digest` and
`check` at 390x844 and 1280x900, from Ariadne revision `7266cc7`. A separate
Playwright script took the pictures, looked for sideways scrolling and
console errors, and read the running animations.

| Pass | 1280 | 390 | Contrast failures, light and dark | What changed after it |
| --- | --- | --- | --- | --- |
| 1 | 1 major, 2 minor | 1 major, 26 minor | 0 | Touch targets of 44 px, 16 px fields on a phone, 24 px checkboxes, links that name their person or event. |
| 2 | 0 | 8 minor | 0 | Taller links and checkbox rows. By eye: checkbox and date field now follow dark mode. |
| 3 | 0 | 1 minor | 0 | Nothing. |

After these three the card got the chart of the company as its main view, so
the page went through three more:

| Pass | 1280 | 390 | Contrast failures, light and dark | What changed after it |
| --- | --- | --- | --- | --- |
| 4 | 0 | 3 minor | 0 | The map link and "Show all people" are 44 px high on a phone. |
| 5 | 0 | 1 minor | 0 | Nothing on the screen. |
| 6 | 0 | 1 minor | 0 | Nothing. |

**Left over:** on a phone the contrast of four items in the top menu could
not be measured, because they are scrolled out of view. The menu was there
before this page, and the same items are measured at 1280 without a failure.

**Motion:** the page fades in over 220 ms and an opened section over 160 ms.
With reduced motion both take 0.01 ms.

**Limits:** Ariadne saw the page with its sections closed; the opened ones
were only looked at in the pictures and by the script. Ariadne's load ceiling
was raised from 30 to 150 in the pass config, because other work kept the
shared machine above 30. It opens one page at a time.
