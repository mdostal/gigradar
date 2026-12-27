# Pricing engine

## Goal

Ask "what should we charge for this?" and get one offer from the owner's own price list, with the reasons and the sources, and an honest "not enough to go on" when that is the truth.

## Where it lives

| Option | For | Against |
| --- | --- | --- |
| **A part of GigRadar with a clean edge (chosen)** | It already holds the jobs with pay, the offers, the applications and the outcomes | One more part in a large program |
| Sosia (the twin) | Knows the skills and the proof | Knows nothing about buyers, offers or what was won |
| Suada | Knows what is being learned | Same, and prices are not lessons |
| A program of its own | Clean | A second copy of jobs and outcomes before anybody else needs prices |

GigRadar owns prices, quotes and outcomes. It **asks Sosia** what is proven and which proven skills go together. **Suada asks it** what a skill would add, to help choose what to learn next. The module takes plain data in and gives plain data out and imports nothing from the apply or scan code, so it can be lifted out. Lift it out when a second program needs to quote by itself.

## How a price is made

1. **Price book.** The owner's offers, prices, floors and rules for who gets which offer. The owner's file, never in this repo. The engine picks from it and never changes it.
2. **Value.** What the problem costs the client now: hours lost, money lost, the hire they would otherwise make. Asked, never guessed.
3. **Proof.** What Sosia can prove for this problem, and rare combinations of proven skills. This decides how strongly to stand behind the price.
4. **Market range.** Posted pay for comparable work. A check on the result, not the source of it.

The answer carries: the offer, the price, up to three reasons with links, the market range with how many jobs are behind it, how sure it is, and what would change it. The owner sees the working. **A client-facing text never contains the working, the floor or an hourly rate**, and a test checks that.

## What posted pay can and cannot say

A trial on one real store found that knowing the skills in a job barely improves a guess at its pay over knowing its title level, and that hourly listings mostly arrive without a description, so contract pay by skill cannot be read yet. So:

- A range is shown only with enough distinct jobs behind it, reposts and flagged pay removed. Otherwise it says how many are missing.
- A skill's difference is always called "jobs that name it pay", never "the skill is worth".
- Hourly, yearly and fixed prices are never mixed into one number.
- Posted is not paid. Only recorded outcomes can say what a client accepts.

## Learning

Each quote is kept with its reasons and what happened: accepted, bargained down, declined, no answer. After enough of them the engine may suggest a change to the price book. The owner decides. Until then it says it has no track record.

## Risks

- **Pricing from job boards pulls prices down.** Boards show the cheap end of advisory work. The market range may never lower a price-book price by itself.
- **False precision.** One offer and a plain reason, not a number to the dollar.
- **Private numbers leaking.** Price book, floors, pay history and quotes stay in the owner's data. This repo holds the engine and made-up examples.
- **Different prices by who the client is.** Price may depend on scope, value and size. It may not depend on personal traits.
