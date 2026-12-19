// Minimal line icon set (24x24, stroke based). No emoji anywhere in the UI.
const S = (body, fill = false) =>
  `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="${fill ? 'currentColor' : 'none'}" stroke="${fill ? 'none' : 'currentColor'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

export const icons = {
  back: S('<path d="M15 18l-6-6 6-6"/>'),
  undo: S('<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  redo: S('<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>'),
  more: S('<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>', true),
  plus: S('<path d="M12 5v14M5 12h14"/>'),
  minus: S('<path d="M5 12h14"/>'),
  play: S('<path d="M7.5 4.8v14.4a.8.8 0 0 0 1.2.7l11.6-7.2a.8.8 0 0 0 0-1.4L8.7 4.1a.8.8 0 0 0-1.2.7z"/>', true),
  pause: S('<rect x="6" y="4.5" width="4" height="15" rx="1.2"/><rect x="14" y="4.5" width="4" height="15" rx="1.2"/>', true),
  stop: S('<rect x="5.5" y="5.5" width="13" height="13" rx="2"/>', true),
  tostart: S('<rect x="4.5" y="5" width="2.6" height="14" rx="1"/><path d="M19 5.9v12.2a.8.8 0 0 1-1.2.7L9.4 12.7a.8.8 0 0 1 0-1.4l8.4-6.1a.8.8 0 0 1 1.2.7z"/>', true),
  metronome: S('<path d="M9.2 3.5h5.6l4.2 17H5z"/><path d="M12 15.5l5.5-8"/><path d="M7.5 15.5h9"/>'),
  sliders: S('<path d="M6 4v5M6 13v7M12 4v9M12 17v3M18 4v3M18 11v9"/><circle cx="6" cy="11" r="2"/><circle cx="12" cy="15" r="2"/><circle cx="18" cy="9" r="2"/>'),
  tracks: S('<rect x="3.5" y="5" width="12" height="3.5" rx="1.2"/><rect x="7.5" y="10.25" width="13" height="3.5" rx="1.2"/><rect x="3.5" y="15.5" width="9" height="3.5" rx="1.2"/>'),
  split: S('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12"/>'),
  copy: S('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/>'),
  trash: S('<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l.9 12.2a1.5 1.5 0 0 0 1.5 1.3h6.2a1.5 1.5 0 0 0 1.5-1.3L17.5 7"/>'),
  share: S('<path d="M12 3.5v12M7.5 8L12 3.5 16.5 8"/><path d="M5 13.5v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/>'),
  import: S('<path d="M12 3.5v12M7.5 11l4.5 4.5 4.5-4.5"/><path d="M5 17.5v1a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-1"/>'),
  download: S('<path d="M12 3.5v12M7.5 11l4.5 4.5 4.5-4.5"/><path d="M5 20.5h14"/>'),
  close: S('<path d="M18 6L6 18M6 6l12 12"/>'),
  mic: S('<rect x="9" y="3" width="6" height="11.5" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/>'),
  edit: S('<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/>'),
  chevron: S('<path d="M9 6l6 6-6 6"/>'),
};

export function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((el) => {
    if (el.dataset.iconDone) return;
    el.insertAdjacentHTML('afterbegin', icons[el.dataset.icon] || '');
    el.dataset.iconDone = '1';
  });
}

export function setIcon(el, name) {
  el.innerHTML = icons[name] || '';
  el.dataset.icon = name;
  el.dataset.iconDone = '1';
}
