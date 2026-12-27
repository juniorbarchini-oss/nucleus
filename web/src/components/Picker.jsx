import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';

// A text field with a list to pick from. The parent owns the text and filters the items.
// Items: {key, title, detail?, official?, exact?}. Only an exact match is ready for Enter, so nothing is picked by accident.
export function Picker({ id, text, items, note, placeholder, describedBy, onText, onPick, onOpen, onClose }) {
  const [open, setOpen] = useState(false);
  const [moved, setMoved] = useState(null);
  const popRef = useRef(null);
  const typedRef = useRef(false);
  const active = items.find((i) => i.key === moved) || items.find((i) => i.exact) || null;
  const optionId = (item) => `${id}-opt-${items.indexOf(item)}`;

  const show = () => {
    if (open) return;
    setOpen(true);
    setMoved(null);
    typedRef.current = false;
    onOpen?.();
  };
  const hide = () => {
    if (!open) return;
    setOpen(false);
    onClose?.();
  };
  const pick = (item) => {
    hide();
    onPick(item);
  };

  // What was typed in full counts as picked when leaving; Escape is the way to drop it.
  const leave = () => {
    const typed = open && typedRef.current && items.find((i) => i.exact);
    if (typed) pick(typed);
    else hide();
  };

  useEffect(() => { if (open) popRef.current?.scrollIntoView({ block: 'nearest' }); }, [open]);
  useEffect(() => {
    if (open && moved) popRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [open, moved]);

  const move = (step) => {
    if (!items.length) return;
    const at = active ? items.indexOf(active) + step : step > 0 ? 0 : items.length - 1;
    setMoved(items[(at + items.length) % items.length].key);
  };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (open) move(e.key === 'ArrowDown' ? 1 : -1);
      else show();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (open && active) pick(active);
      else show();
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      hide();
    }
  };

  return (
    <div className="picker">
      <input
        id={id}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && active ? optionId(active) : undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        value={text}
        placeholder={placeholder}
        onFocus={(e) => e.target.select()}
        onClick={show}
        onBlur={leave}
        onKeyDown={onKeyDown}
        onChange={(e) => { show(); typedRef.current = true; setMoved(null); onText(e.target.value); }}
      />
      <Icon.Chevron className="picker-chevron" />
      {open && (items.length > 0 || note) && (
        <div className="picker-pop" ref={popRef} onMouseDown={(e) => e.preventDefault()}>
          <ul id={`${id}-list`} role="listbox" aria-label="Choices">
            {items.map((item) => (
              <li key={item.key} id={optionId(item)} role="option" aria-selected={item === active} onClick={() => pick(item)}>
                <span className="mono break-all">{item.title}</span>
                {item.official && <span className="tag good">Official</span>}
                {item.detail && <span className="small muted picker-detail">{item.detail}</span>}
              </li>
            ))}
          </ul>
          {note && <p className="small muted picker-note" role="status">{note}</p>}
        </div>
      )}
    </div>
  );
}
