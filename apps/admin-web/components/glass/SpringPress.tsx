import type { ComponentPropsWithoutRef, ElementType } from 'react';

type SpringPressProps<T extends ElementType> = { as?: T } & Omit<ComponentPropsWithoutRef<T>, 'as'>;

/**
 * Gives any element the springy press: it shrinks on :active and overshoots back
 * on release. The motion lives in CSS (`.spring-press`, globals.css) so it costs
 * no JS and is switched off centrally under prefers-reduced-motion.
 */
export function SpringPress<T extends ElementType = 'div'>({ as, className, ...rest }: SpringPressProps<T>) {
  const Tag: ElementType = as ?? 'div';
  return <Tag {...rest} className={['spring-press', className ?? ''].filter(Boolean).join(' ')} />;
}
