# Fenn workflow editor

The editor mounts only inside the Builder tab. React Flow displays the CRM's existing ordered actions. Drag a library action onto the canvas or select a plus between cards. Drag an action vertically to reorder it. Click a card to configure it. Keyboard users can select a card with Enter and use the move buttons, dropdowns and action library. On mobile, tap an action or drag by the grip.

The trigger stays first. Yes proceeds to the next action. Drag the No dot to a later card or End, or use the dropdown. Reordering preserves existing No destinations by identity. If the edit would lose a destination or create a cycle, first change that branch explicitly. A removal from the workflow is terminal on its path. A stage change is allowed only at the end of an opportunity workflow. The CRM still validates drafts and enforces publishing and delivery rules. Undo and redo are per editor session. The view is automatically laid out and freeform coordinates are not stored.

## Local development

From the repository root use Node 22.23.5 or a compatible later version.

```sh
npm ci --ignore-scripts --no-audit
npm ci --prefix ui --ignore-scripts --no-audit
npm run build --prefix ui
git diff --exit-code -- public/workflow-flow.js public/workflow-flow.css public/funnels.js public/admin.html
npm test
```

Commit the two generated public files with their sources. The release host only serves built assets. It needs no frontend build tools or CDN. The JS bundle includes third-party licence notices. The root production dependencies are unchanged.

For the optional browser check install Python Playwright and Chromium locally. Run `python ui/check.py` or set CHROMIUM to the path of your installed Chromium. The check starts a disposable loopback demo with an isolated data directory, a temporary password and no provider environment. It changes a trigger, adds and reorders actions, connects a branch, checks rejection of an unsafe delete, saves a draft, checks persistence, and verifies a narrow viewport. It never publishes the draft.

Rollback through the release process by reverting this UI change as a unit. There is no data migration. Existing drafts use the same schema in both editors.

## Shared CRM styles and navigation

The admin theme uses workspace variables in public/styles.css. Pair text with its surface in both themes. In particular, use --ink on --surface and white on --accent. The booking and billing return pages are outside the admin theme. React renders the shared links and Lucide icons at build time from shell.mjs into public/admin.html. Include that file in the reproducible build check. No client-side framework is needed to follow a navigation link.

Use Ctrl+K or Command+K to filter destinations, Enter to open the first match and Escape to close. The small-screen toolbar exposes the same list through Quick navigation. The Chromium check verifies search, both creation paths and contrast in both themes, including the trigger panel.

## Funnel editor

The CRM navigation opens /admin/funnels. The mounted private routes.json supplies page candidates when FENN_LANDING_DATA is configured. Page titles, text, headings and links are editable. Move blocks with the grip or arrow controls. Add a button pointing to a saved step, form, booking or email preferences. Save and open a separate preview to follow the journey. Form previews are inert, and booking and unsubscribe actions display their destinations without performing them.

Rebuild public/funnels.js with the same UI build. Include it in the generated-file comparison. The editor stores revisions in funnel_drafts. This does not change the public route catalogue or publish edits. Back up the database and mounted route inventory together. Do not change the previous release's public service until matching and approval are complete.
