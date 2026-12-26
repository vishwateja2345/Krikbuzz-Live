import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from '../lib/cx';

export interface TabDef<Id extends string = string> {
  id: Id;
  label: string;
}

/** `arrow`: moved with the keyboard (focus stays on the tab). `click`: pressed or tapped. */
export type SelectSource = 'arrow' | 'click';

interface TabsProps<Id extends string> {
  /** Accessible name of the tablist. */
  label: string;
  /** Makes the tab and panel ids unique when several tab groups are on the page. */
  idPrefix: string;
  tabs: readonly TabDef<Id>[];
  selected: Id;
  onSelect(id: Id, source: SelectSource): void;
  /** Content of the selected tab only; other panels render nothing. */
  children: ReactNode;
  className?: string;
}

export const tabId = (prefix: string, id: string) => `${prefix}-tab-${id}`;
export const panelId = (prefix: string, id: string) => `${prefix}-panel-${id}`;

/** WAI-ARIA tabs with automatic activation: arrow keys / Home / End move focus and selection, with a roving tabindex. */
export function Tabs<Id extends string>({ label, idPrefix, tabs, selected, onSelect, children, className }: TabsProps<Id>) {
  const buttons = useRef(new Map<string, HTMLButtonElement>());

  const go = (index: number) => {
    const next = tabs[(index + tabs.length) % tabs.length]!;
    buttons.current.get(next.id)?.focus();
    onSelect(next.id, 'arrow');
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    switch (event.key) {
      case 'ArrowRight':
        go(index + 1);
        break;
      case 'ArrowLeft':
        go(index - 1);
        break;
      case 'Home':
        go(0);
        break;
      case 'End':
        go(tabs.length - 1);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <div className={cx('tabs', className)}>
      <div role="tablist" aria-label={label} className="tabs__list">
        {tabs.map((tab, index) => {
          const active = tab.id === selected;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                if (el) buttons.current.set(tab.id, el);
                else buttons.current.delete(tab.id);
              }}
              type="button"
              role="tab"
              id={tabId(idPrefix, tab.id)}
              className="tabs__tab"
              aria-selected={active}
              aria-controls={panelId(idPrefix, tab.id)}
              tabIndex={active ? 0 : -1}
              onClick={() => onSelect(tab.id, 'click')}
              onKeyDown={(e) => onKeyDown(e, index)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      <div role="tabpanel" id={panelId(idPrefix, selected)} aria-labelledby={tabId(idPrefix, selected)} className="tabs__panel">
        {children}
      </div>
    </div>
  );
}
