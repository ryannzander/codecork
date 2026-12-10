/** Line icons, 16px, drawn on a 16 grid with a 1.3 stroke. */
const svg = (body: string): string =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  plus: svg(`<path d="M8 3.5v9M3.5 8h9"/>`),
  up: svg(`<path d="M8 12.5v-9M4.25 7.25 8 3.5l3.75 3.75"/>`),
  stop: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor"/></svg>`,
  reload: svg(`<path d="M12.5 8a4.5 4.5 0 1 1-1.4-3.25"/><path d="M12.6 2.75v2.5h-2.5"/>`),
  external: svg(`<path d="M9 3.5h3.5V7M12.25 3.75 7.5 8.5"/><path d="M11 9.5v2.25a.75.75 0 0 1-.75.75h-6a.75.75 0 0 1-.75-.75v-6a.75.75 0 0 1 .75-.75H6.5"/>`),
  code: svg(`<path d="m5.75 5.25-2.75 2.75 2.75 2.75M10.25 5.25 13 8l-2.75 2.75"/>`),
  sidebar: svg(`<rect x="2.5" y="3" width="11" height="10" rx="1.75"/><path d="M6.25 3v10"/>`),
  compose: svg(`<path d="M8 3.25H4.5A1.5 1.5 0 0 0 3 4.75v6.75A1.5 1.5 0 0 0 4.5 13h6.75a1.5 1.5 0 0 0 1.5-1.5V8"/><path d="m7 9 .4-1.9 4.9-4.9a.9.9 0 0 1 1.3 0l.2.2a.9.9 0 0 1 0 1.3L8.9 8.6 7 9Z"/>`),
  folder: svg(`<path d="M2.5 5a1.25 1.25 0 0 1 1.25-1.25h2.4l1.35 1.5h4.75A1.25 1.25 0 0 1 13.5 6.5v4.75a1.25 1.25 0 0 1-1.25 1.25h-8.5A1.25 1.25 0 0 1 2.5 11.25V5Z"/>`),
  folderPlus: svg(`<path d="M2.5 5a1.25 1.25 0 0 1 1.25-1.25h2.4l1.35 1.5h4.75A1.25 1.25 0 0 1 13.5 6.5v4.75a1.25 1.25 0 0 1-1.25 1.25h-8.5A1.25 1.25 0 0 1 2.5 11.25V5Z"/><path d="M8 7.5v3M6.5 9h3"/>`),
  gear: svg(`<circle cx="8" cy="8" r="1.9"/><path d="M8 2.25v1.5M8 12.25v1.5M2.25 8h1.5M12.25 8h1.5M3.95 3.95 5 5M11 11l1.05 1.05M3.95 12.05 5 11M11 5l1.05-1.05"/>`),
  trash: svg(`<path d="M3.5 4.5h9M6.5 4.5V3.25h3V4.5M4.75 4.5l.5 7.75h5.5l.5-7.75"/>`),
  file: svg(`<path d="M9 2.5H5A1.25 1.25 0 0 0 3.75 3.75v8.5A1.25 1.25 0 0 0 5 13.5h6a1.25 1.25 0 0 0 1.25-1.25V5.75L9 2.5Z"/><path d="M9 2.5v3.25h3.25"/>`),
  search: svg(`<circle cx="7.25" cy="7.25" r="3.75"/><path d="m10.25 10.25 2.75 2.75"/>`),
  pencil: svg(`<path d="m3.25 12.75.5-2.6 6.9-6.9a1.1 1.1 0 0 1 1.55 0l.55.55a1.1 1.1 0 0 1 0 1.55l-6.9 6.9-2.6.5Z"/>`),
  eye: svg(`<path d="M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8Z"/><circle cx="8" cy="8" r="1.75"/>`),
  diff: svg(`<path d="M5 3v6.5M5 13v-.01M11 13V6.5M11 3v.01"/><circle cx="5" cy="11.25" r="1.5"/><circle cx="11" cy="4.75" r="1.5"/>`),
  lasso: svg(`<ellipse cx="8" cy="7" rx="5.25" ry="3.75" stroke-dasharray="2.2 2.2"/><path d="M5.5 10.25c-.6 1.4-.2 2.6 1 3.25"/>`),
  chevron: svg(`<path d="m4.5 6.25 3.5 3.5 3.5-3.5"/>`),
  check: svg(`<path d="m3.5 8.5 3 3 6-7"/>`),
  undo: svg(`<path d="M5.75 3.5 3 6.25 5.75 9"/><path d="M3.25 6.25h6a3.25 3.25 0 0 1 0 6.5H7"/>`),
  box: svg(`<path d="m8 2.25 5 2.75v6L8 13.75 3 11V5l5-2.75Z"/><path d="M3.2 5.1 8 7.75l4.8-2.65M8 7.75v5.9"/>`),
  image: svg(`<rect x="2.5" y="3" width="11" height="10" rx="1.75"/><circle cx="6" cy="6.5" r="1"/><path d="m3 11.5 3.25-3 2.5 2.25 1.75-1.5 2.75 2.5"/>`),
  x: svg(`<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>`),
  warn: svg(`<path d="M8 2.75 14 13H2L8 2.75Z"/><path d="M8 6.75v3M8 11.4v.01"/>`),
};
