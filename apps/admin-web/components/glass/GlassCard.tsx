'use client';

import type { ElementType, FormEventHandler, HTMLAttributes, PointerEvent } from 'react';

export type GlassCardProps = Omit<HTMLAttributes<HTMLElement>, 'onSubmit'> & {
  /** Element to render; a card is a `div` unless it carries its own semantics. */
  as?: ElementType;
  /** Adds the pointer-following glare (and its hover reveal). */
  interactive?: boolean;
  /** Only meaningful with `as="form"`: the card is then the form itself, so its fields sit directly on the glass. */
  onSubmit?: FormEventHandler<HTMLFormElement>;
  noValidate?: boolean;
};

/**
 * The liquid glass surface: blur + vibrancy, a specular rim and a soft shadow
 * (all in `.glass`, globals.css). When `interactive`, a light spot follows the
 * pointer across the lens by publishing the pointer position as `--mx/--my`.
 *
 * The glare is opt-in rather than on every card: a pointermove handler on every
 * static panel is wasted work on a page with dozens of them.
 */
export function GlassCard({ as: Tag = 'div', interactive = false, className, onPointerMove, ...rest }: GlassCardProps) {
  function track(e: PointerEvent<HTMLElement>) {
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - r.left}px`);
    el.style.setProperty('--my', `${e.clientY - r.top}px`);
    onPointerMove?.(e);
  }

  return (
    <Tag
      {...rest}
      className={['glass', interactive ? 'glass-interactive' : '', className ?? ''].filter(Boolean).join(' ')}
      onPointerMove={interactive ? track : onPointerMove}
    />
  );
}
