import { shortcutScope } from './input'
import { isTransportTextTarget } from './transportShortcuts'

/**
 * Instrument and device editors set this so notes can be auditioned while
 * parameters change. File, render, settings, and confirmation modals do not.
 */
export const AUDITION_DIALOG_SELECTOR = '[data-audition-dialog]'

const DIALOG_SELECTOR = '[role="dialog"],dialog,[aria-modal="true"]'
/** Same fields shortcutScope calls text, plus `<select>`, which that check leaves as a control. */
const TYPING_FIELD_SELECTOR = 'input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]),textarea,select,[contenteditable="true"],[data-selectable-text],[role="textbox"],[role="searchbox"],[role="spinbutton"]'
/** Controls whose native Space press must win over transport inside an audition dialog. */
const SPACE_CONTROL_SELECTOR = 'button,summary,a[href],select,input[type="checkbox"],input[type="radio"],input[type="file"],[role="button"],[role="checkbox"],[role="switch"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]'
const BLOCKING_MODAL_SELECTOR = '[aria-modal="true"]:not([data-audition-dialog]),dialog[open]:not([data-audition-dialog])'

/** Text, textarea, select, and contenteditable keep their keys even inside an audition dialog. */
export function isProtectedTypingField(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target instanceof HTMLElement && target.isContentEditable) return true
  return !!target.closest(TYPING_FIELD_SELECTOR)
}

function auditionDialogOf(target: Element): Element | null {
  const dialog = target.closest(DIALOG_SELECTOR)
  return dialog?.closest(AUDITION_DIALOG_SELECTOR) ? dialog : null
}

/**
 * Musical typing stays off in text fields and in blocking dialogs.
 * An open instrument/device editor still plays, except in those fields.
 * `shortcutScope` reports every dialog as `'dialog'` before it looks for text,
 * so the field check has to run again here.
 */
export function musicalTypingSuppressed(target: EventTarget | null): boolean {
  const scope = shortcutScope(target)
  if (scope === 'text' || scope === 'outside') return true
  if (scope !== 'dialog') return false
  if (!(target instanceof Element) || !auditionDialogOf(target)) return true
  return isProtectedTypingField(target)
}

/**
 * Space transport yields to blocking modals. An audition dialog keeps it,
 * except on a text field or a control that activates on Space.
 * A blocking modal anywhere in `root` still wins, even if focus is elsewhere.
 */
export function transportDialogBlocks(target: EventTarget | null, root: ParentNode = document): boolean {
  if (root.querySelector(BLOCKING_MODAL_SELECTOR)) return true
  if (!(target instanceof Element)) return false
  const dialog = target.closest(DIALOG_SELECTOR)
  if (!dialog) return false
  if (!dialog.closest(AUDITION_DIALOG_SELECTOR)) return true
  return isProtectedTypingField(target) || isTransportTextTarget(target) || !!target.closest(SPACE_CONTROL_SELECTOR)
}
