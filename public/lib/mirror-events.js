// rrweb event filtering for mirror mode.

export const EventType = { FullSnapshot: 2, IncrementalSnapshot: 3, Meta: 4 };
export const Source = {
  MouseMove: 1,
  MouseInteraction: 2,
  Scroll: 3,
  Input: 5,
  TouchMove: 6,
  Drag: 12,
  Selection: 14,
};

// Pointer and selection replay would fight with the user's own pointer and selection.
const DROPPED = new Set([Source.MouseMove, Source.MouseInteraction, Source.TouchMove, Source.Drag, Source.Selection]);

// Drops server events that would undo what the user is doing locally right now:
// value updates for the field being typed in, and scrolls of something just scrolled.
export function filterEvents(events, { focusId = null, recentlyScrolled = () => false } = {}) {
  return events.filter((e) => {
    if (e.type !== EventType.IncrementalSnapshot) return true;
    const { source, id } = e.data;
    if (DROPPED.has(source)) return false;
    if (source === Source.Input && id === focusId) return false;
    if (source === Source.Scroll && recentlyScrolled(id)) return false;
    return true;
  });
}

const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image', 'hidden']);

export function isTextField(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.tagName === 'TEXTAREA') return !el.readOnly && !el.disabled;
  if (el.tagName !== 'INPUT') return false;
  return !NON_TEXT_INPUTS.has((el.type || 'text').toLowerCase()) && !el.readOnly && !el.disabled;
}
