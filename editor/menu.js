// Square menus: the editor's own drop-down in place of the system's pop-up menu (the Mac
// draws a <select>'s list itself: blue, rounded, light). squareMenu(select) keeps the
// <select> as the source of truth, out of sight, and puts a button in its place that opens
// a dark, square list. The code that fills the select, reads or sets its value, and listens
// for 'change' carries on as before: the button follows the options and the value, and a
// choice from the list sets the value and sends 'change'.
//
// Mouse: click the button, click a row. Keys: Tab to the button, Enter or ↓ opens, ↑ ↓ move,
// Enter chooses, Esc closes. Afterwards the keys go back to the editor (nothing keeps focus).

let openMenu = null; // { close } of the list that's showing

export function squareMenu(sel) {
  if (sel.dataset.square) return;
  sel.dataset.square = '1';
  sel.classList.add('sq-source');
  sel.tabIndex = -1;
  sel.setAttribute('aria-hidden', 'true');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'sq-menu';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-label', sel.getAttribute('aria-label') || '');
  if (sel.title) btn.title = sel.title;
  const label = document.createElement('span');
  label.className = 'sq-label';
  const caret = document.createElement('span');
  caret.className = 'sq-caret';
  caret.textContent = '▾';
  btn.append(label, caret);
  sel.after(btn);

  const refresh = () => {
    const o = sel.options[sel.selectedIndex];
    label.textContent = o ? o.textContent : '';
    btn.disabled = sel.disabled || !sel.options.length;
  };

  // Code sets .value / .selectedIndex directly (no event): follow those too.
  for (const prop of ['value', 'selectedIndex']) {
    const d = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, prop);
    Object.defineProperty(sel, prop, {
      configurable: true,
      get() { return d.get.call(this); },
      set(v) { d.set.call(this, v); refresh(); },
    });
  }
  new MutationObserver(refresh).observe(sel, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['disabled', 'selected'] });
  sel.addEventListener('change', refresh);
  refresh();

  const choose = (i) => {
    if (i !== sel.selectedIndex) {
      sel.selectedIndex = i;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    refresh();
  };

  function open() {
    if (openMenu) openMenu.close();
    const list = document.createElement('ul');
    list.className = 'sq-list';
    list.setAttribute('role', 'listbox');
    list.tabIndex = -1;
    const rows = [...sel.options].map((o, i) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.textContent = o.textContent;
      li.dataset.value = o.value;
      if (o.disabled) li.classList.add('off');
      if (i === sel.selectedIndex) { li.classList.add('on'); li.setAttribute('aria-selected', 'true'); }
      li.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus where it is
      li.addEventListener('click', () => { if (!o.disabled) { close(); choose(i); } });
      li.addEventListener('mousemove', () => mark(i));
      return li;
    });
    list.append(...rows);
    // Inside the panel it belongs to (if any), so clicking a row doesn't count as a click outside it.
    (btn.closest('.menu') || document.body).append(list);

    // Under the button, at least as wide; above it if there's no room below.
    const r = btn.getBoundingClientRect();
    list.style.minWidth = `${Math.round(r.width)}px`;
    const h = list.offsetHeight;
    const below = innerHeight - r.bottom - 8;
    list.style.top = `${Math.round(below >= h || below >= r.top ? r.bottom - 1 : r.top - h + 1)}px`;
    list.style.left = `${Math.round(Math.max(4, Math.min(r.left, innerWidth - list.offsetWidth - 4)))}px`;
    if (below < h && below < r.top) list.classList.add('up');

    let at = sel.selectedIndex;
    function mark(i) {
      at = i;
      rows.forEach((li, j) => li.classList.toggle('at', j === i));
      rows[i]?.scrollIntoView({ block: 'nearest' });
    }
    mark(at);

    const step = (d) => {
      for (let k = 1; k <= rows.length; k++) {
        const j = (at + d * k + rows.length) % rows.length;
        if (!rows[j].classList.contains('off')) return mark(j);
      }
    };
    const onKey = (e) => {
      const keys = { ArrowDown: () => step(1), ArrowUp: () => step(-1), Home: () => mark(0), End: () => mark(rows.length - 1),
        Enter: () => { const i = at; close(); if (i >= 0 && !rows[i].classList.contains('off')) choose(i); },
        Escape: () => close(), Tab: () => close() };
      const f = keys[e.key];
      if (!f) return;
      e.preventDefault();
      e.stopPropagation();
      f();
    };
    const outside = (e) => { if (e.target !== btn && !btn.contains(e.target) && !list.contains(e.target)) close(); };
    const away = (e) => { if (!list.contains(e.target)) close(); };

    function close() {
      if (openMenu?.close !== close) return;
      openMenu = null;
      list.remove();
      btn.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', outside, true);
      removeEventListener('resize', close);
      document.removeEventListener('scroll', away, true);
      btn.blur(); // the keys go back to the editor
    }
    openMenu = { close, btn };
    btn.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', outside, true);
    addEventListener('resize', close);
    document.addEventListener('scroll', away, true);
  }

  btn.addEventListener('click', () => {
    if (openMenu?.btn === btn) openMenu.close();
    else open();
  });
  // Enter or ↓ on the focused button opens the list (Space stays play/pause).
  btn.addEventListener('keydown', (e) => {
    if (openMenu?.btn === btn) return;
    if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); open(); }
  });
  return btn;
}
