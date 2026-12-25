// SPDX-License-Identifier: AGPL-3.0-only
// Shared with design/identity/source/lib.py (Lucide and Feather, see NOTICE).
// Keyboard, exit, bell, command, meeting, tool, eye and person are drawn here for Weft.
const paths = {
  alert: "M10 4q2-3 4 0l8 14q1 3-2 3H4q-3 0-2-3Z M12 9v4 M12 17h.1",
  more: "M6 12a.8.8 0 1 1-1.6 0 .8.8 0 1 1 1.6 0 M13 12a.8.8 0 1 1-1.6 0 .8.8 0 1 1 1.6 0 M20 12a.8.8 0 1 1-1.6 0 .8.8 0 1 1 1.6 0",
  pin: "M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 0 1 16 0 M15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  eye: "M2 12Q12 -3 22 12Q12 27 2 12Z M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  search: "M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-2 6 6 6",
  plus: "M5 12h14M12 5v14",
  lock: "M4 10h16v11H4zM7 10V7a5 5 0 1 1 10 0v3m-5 5v2",
  refresh: "M21 12a9 9 0 1 1-3-6.7L21 8 M21 3v5h-5",
  package: "M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5m-9 5v10M8 4.5l8.5 5",
  inbox:
    "M22 12h-6l-2 3h-4l-2-3H2 M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z",
  "chevron-left": "M15 18l-6-6 6-6",
  "chevron-right": "M9 18l6-6-6-6",
  "chevron-down": "M6 9l6 6 6-6",
  x: "M5 5l14 14m0-14L5 19",
  check: "M4 12l5 5L20 6",
  users: "M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm-12 12a8 6 0 0 1 16 0M17 5a4 4 0 0 1 0 7m2 3q3 1 3 5",
  calendar: "M3 5h18v16H3zM7 3v4m10-4v4M3 10h18M7 14h2m4 0h2M7 17h2",
  sliders:
    "M2 7h3m6 0h11M2 17h11m6 0h3M5 7a3 3 0 1 0 6 0 3 3 0 0 0-6 0Zm8 10a3 3 0 1 0 6 0 3 3 0 0 0-6 0Z",
  phone:
    "M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92Z",
  mail: "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M22 6l-10 7L2 6",
  filter: "M3 6h18 M7 12h10 M10 18h4",
  pencil: "M4 20l5-1 12-12-4-4L5 15zM13 7l4 4",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z M12 6v6l4 2",
  paperclip:
    "M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48",
  link: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71 M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
  "arrow-left": "M19 12H5 M12 19l-7-7 7-7",
  info: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z M12 16v-4 M12 8h.01",
  "check-circle": "M22 11.08V12a10 10 0 1 1-5.93-9.14 M22 4L12 14.01l-3-3",
  undo: "M8 4 3 9l5 5M3 9h12a6 6 0 0 1 0 12h-4",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5m13 13L20 20M4 20l1.5-1.5m13-13L20 4",
  moon: "M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z",
  building:
    "M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2 M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2 M10 6h4 M10 10h4 M10 14h4 M10 18h4",
  list: "M8 6h13 M8 12h13 M8 18h13 M3 6h1 M3 12h1 M3 18h1",
  enter: "M20 5v10H4m6-6-6 6 6 6",
  "arrow-right": "M3 12h17m-7-7 7 7-7 7",
  tag: "M3 3h8l10 10-8 8L3 11zM9 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z",
  message: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z",
  home: "M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M9 22V12h6v10",
  grid: "M3 3h7v7H3Z M14 3h7v7h-7Z M14 14h7v7h-7Z M3 14h7v7H3Z",
  picker: "M4 20l5-1 12-12-4-4L5 15zM13 7l4 4",
  palette:
    "M12 22a10 10 0 1 1 10-10c0 2.5-2 3.5-4 3.5h-2a2 2 0 0 0-1.5 3.3c.4.5.5 1 .5 1.5 0 1-1 1.7-3 1.7Z M7.5 10.5h.01 M12 7.5h.01 M16.5 10.5h.01",
  "user-plus":
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z M19 8v6 M22 11h-6",
  history: "M3 11a9 9 0 1 1 1 6M3 5v6h6m3-4v6l4 2",
  file: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z M14 2v4a2 2 0 0 0 2 2h4 M16 13H8 M16 17H8 M10 9H8",
  keyboard:
    "M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2Z M6 9h.1 M10 9h.1 M14 9h.1 M18 9h.1 M6 12h.1 M10 12h.1 M14 12h.1 M18 12h.1 M8 15h8",
  exit: "M10 4H5v16h5 M9 12h12 M16 7l5 5-5 5",
  bell: "M4 17h16l-2-4V9a6 6 0 0 0-12 0v4z M10 20q2 2 4 0",
  type: "M5 8V5h14v3 M12 5v14 M9 19h6",
  size: "M3 19 9 5l6 14 M5 14h8 M16 19l3-7 3 7 M17 17h4",
  radius: "M4 20V10a6 6 0 0 1 6-6h10 M10 20h1 M16 20h1 M20 15v1 M20 9v1",
  board: "M3 4h18v16H3Z M9 4v16 M15 4v16 M5.5 8h1 M11.5 8h1 M17.5 8h1 M5.5 12h1 M11.5 12h1",
  grip: "M9 5h.2 M15 5h.2 M9 12h.2 M15 12h.2 M9 19h.2 M15 19h.2",
  panel: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2 M9 4v16 M5.8 8h.4 M5.8 12h.4",
  agent: "M2 7c10 0 10 10 20 10M2 12h20M2 17C12 17 12 7 22 7M7 4h10M7 20h10",
  tickbox: "M19 11v9H3V4h12M8 11l4 4L22 4",
  fields: "M3 4h18v16H3zM3 10h18M9 10v10",
  roles: "M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM8 11l3 3 5-5",
  deal: "M3 19V5m0 14h18M6 15l4-5 4 3 6-7m-5 0h5v5",
  quote: "M4 3h16v18l-4-2-4 2-4-2-4 2zM8 8h8m-8 4h5",
  desktop: "M2 4h20v13H2zM8 21h8m-4-4v4",
  files: "M2 5h8l2 3h10v12H2zM2 11h20",
  redo: "M16 4l5 5-5 5m5-5H9a6 6 0 0 0 0 12h4",
  download: "M12 2v13m-5-5 5 5 5-5M4 15v5h16v-5",
  command: "M5 5l7 7-7 7 M13 19h6",
  // A shop front: the person comes to us.
  meeting:
    "M4 4h16l2 5a3 3 0 0 1-5 1 3 3 0 0 1-5 0 3 3 0 0 1-5 0 3 3 0 0 1-5-1Z M4 11v9h16v-9 M10 20v-5h4v5",
  tool: "M14.5 6.5a4.5 4.5 0 0 1 6-1l-3 3 .5 2 2 .5 3-3a4.5 4.5 0 0 1-6 5.5L8 22l-4-4 8.5-9a4.5 4.5 0 0 1 2-2.5Z",
  person: "M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 21q0-6 8-6t8 6",
} as const;

export type IconName = keyof typeof paths;

/** Decorative by design. The surrounding control supplies the accessible name. */
export function Icon({ name, size = 17 }: { name: IconName; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "check" ? 2.4 : name === "agent" ? 2 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

/** One icon for each kind of activity, on every page. */
export const ACTIVITY_ICON = {
  call: "phone",
  meeting: "meeting",
  task: "tickbox",
  visit: "tool",
} as const satisfies Record<string, IconName>;

export function routeIcon(href: string): IconName {
  switch (href) {
    case "/":
      return "home";
    case "/contacts":
      return "users";
    case "/agenda":
      return "calendar";
    case "/settings":
      return "sliders";
    case "/settings/appearance":
      return "palette";
    case "/notifications":
      return "bell";
    case "/records":
      return "grid";
    case "/contacts/new":
      return "user-plus";
    case "/vendite":
      return "deal";
    case "/plugins/com.weft.after-sales":
      return "tool";
    case "/plugins/com.weft.conversations":
      return "message";
    default:
      return href.startsWith("/settings#") ? "sliders" : "package";
  }
}
