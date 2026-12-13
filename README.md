# IC Work Board

Innovation Center task dashboard. Five tabs (Overview, Board, Projects, Timeline, My tasks), reading and writing the **IC Tasks** and **IC Projects** databases in Notion.

- `public/index.html`: the whole front end, as one page
- `functions/api/[[route]].js`: a small API that talks to Notion (it runs on Cloudflare Pages Functions)

Login is handled by **Cloudflare Access** (a one-time PIN sent to a work email). The API refuses any email that isn't in the `TEAM` list at the top of `functions/api/[[route]].js`.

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

## Adding a team member

1. Add their email and display name to `TEAM` in `functions/api/[[route]].js`.
2. Add their email to the Cloudflare Access policy.

## API

- `GET /api/data`: returns the signed-in user, all tasks and all projects
- `POST /api/tasks`: creates a task (`title` is required; `projectId`, `status`, `priority`, `owner`, `due`, `notes` are optional)
- `PATCH /api/tasks/:id`: updates any of the fields above
- `DELETE /api/tasks/:id`: moves the task to Notion's trash
- `POST /api/tasks/:id/restore`: brings it back from the trash
