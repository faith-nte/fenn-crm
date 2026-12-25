// Build the shared workspace navigation once. Each route still works as a normal link.
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { readFileSync, writeFileSync } from "node:fs";
import {
  LayoutDashboard,
  UsersRound,
  MessagesSquare,
  CalendarDays,
  Columns3,
  WalletCards,
  Megaphone,
  Workflow,
  PanelsTopLeft,
  Settings2,
  ExternalLink,
  PanelLeft,
  Search,
} from "lucide-react";
const groups = [
  [
    "Workspace",
    [
      ["Dashboard", "dashboard", "?view=dashboard", LayoutDashboard],
      ["Contacts", "contacts", "", UsersRound],
      ["Conversations", "conversations", "conversations", MessagesSquare],
      ["Calendar", "calendar", "calendar", CalendarDays],
      ["Pipeline", "pipeline", "pipeline", Columns3],
    ],
  ],
  [
    "Business",
    [
      ["Payments", "payments", "payments", WalletCards],
      ["Marketing", "marketing", "marketing", Megaphone],
      ["Automation", "automation", "automation", Workflow],
      ["Landing pages", null, "landing-pages", PanelsTopLeft],
    ],
  ],
  ["System", [["Developer Settings", "developer", "developer", Settings2]]],
];
const book = "/book/freedom-15-website";
const icon = (Icon) =>
  h(Icon, { size: 18, strokeWidth: 1.8, "aria-hidden": true });
function Link({ item: [label, id, path, Icon], quick }) {
  return h(
    "a",
    {
      id: id && !quick ? id + "-link" : undefined,
      href: "/admin/" + path,
      "aria-label": label,
      title: label,
    },
    h("span", { className: "nav-icon", "aria-hidden": true }, icon(Icon)),
    h("span", { className: "nav-label" }, label),
  );
}
function Navigation() {
  return h(
    "nav",
    { "aria-label": "CRM" },
    groups.map(([group, items]) =>
      h(
        "div",
        { className: "nav-group", key: group },
        h("span", { className: "nav-group-name" }, group),
        items.map((item) => h(Link, { item, key: item[0] })),
      ),
    ),
  );
}
const file = "../public/admin.html";
let html = readFileSync(file, "utf8")
  .replace(/<nav aria-label="CRM">[\s\S]*?<\/nav>/, render(h(Navigation)))
  .replace(
    /<nav aria-label="Quick navigation" id="quick-nav-list">[\s\S]*?<\/nav>/,
    render(
      h(
        "nav",
        { "aria-label": "Quick navigation", id: "quick-nav-list" },
        ...groups.flatMap(([, items]) =>
          items.map((item) => h(Link, { item, quick: true, key: item[0] })),
        ),
        h("a", { href: book }, icon(ExternalLink), "Booking page"),
      ),
    ),
  )
  .replace(
    /(<button [^>]*id="collapse-sidebar"[^>]*>).*?(<\/button>)/,
    "$1" + render(icon(PanelLeft)) + "$2",
  )
  .replace(
    /(<button [^>]*id="quick-nav-open"[^>]*>).*?(<span class="ws-search-label">)/,
    "$1" + render(icon(Search)) + "$2",
  );
let index = 0;
const metrics = [UsersRound, MessagesSquare, CalendarDays, WalletCards];
html = html.replace(
  /<span class="metric-icon" aria-hidden="true">.*?<\/span>/g,
  () =>
    render(
      h(
        "span",
        { className: "metric-icon", "aria-hidden": true },
        icon(metrics[index++]),
      ),
    ),
);
if (index !== 4 || !html.includes('class="nav-group"'))
  throw Error("Check workspace markup");
writeFileSync(file, html);
