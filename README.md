# IC Work Board

Innovation Center task dashboard. Five tabs (Overview, Board, Projects, Timeline, My tasks), reading and writing the **IC Tasks** and **IC Projects** databases in Notion.

- `public/index.html`: the whole front end, as one page
- `src/api.js`: a small API that talks to Notion and handles sign-in
- `src/worker.js` + `wrangler.jsonc`: runs it as a Cloudflare Worker

Login is built in: each team member signs in with their work email and a personal password. Passwords are Cloudflare **secrets** (`PW_MOSTAFA`, `PW_ABDULLAH`, `PW_JANA`), and the team list is `TEAM` at the top of `src/api.js`. A signed, HttpOnly session cookie keeps people signed in for 30 days.

## Cloudflare Pages settings

| Setting | Value |
|---|---|
| Framework preset | None |
| Build command | *(leave empty)* |
| Build output directory | `public` |

## Environment variables (Settings → Variables and Secrets)

| Name | Value | Type |
|---|---|---|
| `NOTION_TOKEN` | your Notion integration secret (`ntn_…`) | **Secret** |
| `TASKS_DS` | `431deac2-2315-8142-8aed-000b24efbf6b` | Text |
| `PROJECTS_DS` | `42fdeac2-2315-81a4-86be-000bb7516970` | Text |
| `PW_MOSTAFA`, `PW_ABDULLAH`, `PW_JANA` | each person's password (at least 8 characters) | **Secret** |

## Settings tab and the daily quote

The last tab, **Settings**, is open to everyone and changes only how the board looks for that person.

- **Style**: Modern (the default) or Cozy, with Light or Dark for Cozy. Cozy changes the look only (colours, fonts, spacing); every tab, panel and button works the same. Saved in this browser only.
- **Daily quote**: one quote per day at the top of Overview, fetched live from [ZenQuotes](https://zenquotes.io/) (a switch hides it). Quotes are not saved anywhere.

## Adding a team member

1. Add a line to `TEAM` in `src/api.js` with their email, display name and a secret name (for example `PW_OMAR`).
2. In Cloudflare, add that secret with their password.

To reset a password, edit that person's secret in Cloudflare.

## API

- `GET /api/data`: returns the signed-in user, all tasks and all projects
- `POST /api/tasks`: creates a task (`title` is required; `projectId`, `status`, `priority`, `owner`, `due`, `notes` are optional)
- `PATCH /api/tasks/:id`: updates any of the fields above
- `DELETE /api/tasks/:id`: moves the task to Notion's trash
- `POST /api/tasks/:id/restore`: brings it back from the trash
- `GET /api/quote`: today's quote as `{text, author, source}` (`502` if ZenQuotes can't be reached)
