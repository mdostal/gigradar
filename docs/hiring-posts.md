# Hiring posts

Some senior work is never listed: a founder writes "we need a fractional
CTO, message me". GigRadar keeps such a post once, with the words that show
it is a real hire, and the agent takes it to a message draft. Nothing is
sent, and the draft is not stored.

## Use

Give an agent the link or the text of a post, or let it read the post in
your visible browser tab, and ask it to follow the
[`gigradar-hiring-posts`](../.claude/skills/gigradar-hiring-posts/SKILL.md)
skill. It reads and records the post, researches company and founder, checks
what is on record and shows you the draft with its sources.

| Tool | What it does |
| --- | --- |
| `record_hiring_posts` | Keeps 1 to 20 posts with the agent's reading. A reading whose quotes are not in the post is refused. |
| `update_hiring_post` | A new reading, company, founder note, "nothing public", gone, same need as another post, or erase. |
| `list_hiring_posts` | Posts to research and the ranked ones; `view` for unclear, aside and gone; `id` for one post. |

- **Who counts.** The agent reads and GigRadar checks the quotes. Your
  answer counts over the agent's. A changed text needs a new reading.
- **Order.** Your role order, then paid, pay unknown, equity only, then the
  newest. A post gets a place only after research: a company dossier that is
  still valid, or "nothing public" with the pages tried.
- **Unknown** pay, country or company never sets a post aside.
- **`corrected`** counts the shown posts you answered and how many were real
  hires, per platform. Under 20 answers it says "too few to say".

## Config

The section `hiringPosts` in `config.json`, saved with
`save_config_section`. Everything is optional. Restart every GigRadar
process after an update before you add it: an older one drops the section
when it saves.

| Key | Meaning |
| --- | --- |
| `roles` | `{ id, label }`, most wanted first. A post for none of them is set aside. |
| `countries` | The only countries to show. Absent means no limit. |
| `equityOnly` | `last` (default) or `aside`. |
| `keepDays` | Days after the last sighting until a post is erased. Default 90. |
| `searches`, `dailyLimits`, `connectionNotes` | Accepted, not used yet. Search links must be `https`, at most 20. |

## Other people's data

- Posts stay in your local store. An email address or phone number is shown
  only for one post, on request.
- After `keepDays` without an open follow-up, the next write erases text,
  quotes, link, author, headline, company and founder note. A one-way key,
  the platform, the readings' intent and the dates stay, so the same post is
  not judged twice. `update_hiring_post` with `erase` does it at once.
  Erased text is overwritten in the database file.
- Backups keep erased text until they expire, and the database's `-wal` file
  can hold it until SQLite next writes that file back.

**Account risk:** LinkedIn's
[User Agreement](https://www.linkedin.com/legal/user-agreement) (8.2) forbids
automated access and can lead to a restricted account, so read posts there
only in the visible tab, few at a time, and stop at any warning.
