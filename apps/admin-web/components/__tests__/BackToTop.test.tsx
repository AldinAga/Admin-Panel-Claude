import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import BackToTop from '@/components/BackToTop';

let reduced = false;
const scrollTo = vi.fn();

function scrollPast(y: number) {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
  act(() => {
    window.dispatchEvent(new Event('scroll'));
  });
}

beforeEach(() => {
  reduced = false;
  scrollTo.mockClear();
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  window.scrollTo = scrollTo as unknown as typeof window.scrollTo;
  window.matchMedia = ((q: string) => ({
    matches: reduced && q.includes('prefers-reduced-motion'),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('BackToTop', () => {
  it('is absent on the first screen', () => {
    render(<BackToTop />);
    expect(screen.queryByRole('button', { name: 'Nazad na vrh' })).toBeNull();
  });

  it('appears after a small scroll (240 px), also on pages only 1 to 2 screens tall, and goes again at the top', () => {
    render(<BackToTop />);
    scrollPast(240);
    expect(screen.queryByRole('button', { name: 'Nazad na vrh' })).toBeNull();
    scrollPast(241);
    expect(screen.getByRole('button', { name: 'Nazad na vrh' })).toHaveAttribute('type', 'button');
    scrollPast(0);
    expect(screen.queryByRole('button', { name: 'Nazad na vrh' })).toBeNull();
  });

  it('on a very short window the threshold is the window height, never more than a screen', () => {
    Object.defineProperty(window, 'innerHeight', { value: 150, configurable: true });
    render(<BackToTop />);
    scrollPast(150);
    expect(screen.queryByRole('button', { name: 'Nazad na vrh' })).toBeNull();
    scrollPast(151);
    expect(screen.getByRole('button', { name: 'Nazad na vrh' })).toBeTruthy();
  });

  it('scrolls smoothly and moves focus to the main region', () => {
    render(
      <>
        <main id="main-content">sadržaj</main>
        <BackToTop />
      </>
    );
    scrollPast(1500);
    fireEvent.click(screen.getByRole('button', { name: 'Nazad na vrh' }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    expect(document.activeElement).toBe(document.getElementById('main-content'));
  });

  it('does not animate under reduced motion', () => {
    reduced = true;
    render(<BackToTop />);
    scrollPast(1500);
    fireEvent.click(screen.getByRole('button', { name: 'Nazad na vrh' }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
  });

  it('is inert and hidden from assistive technology while the drawer is open', () => {
    render(<BackToTop inert />);
    scrollPast(1500);
    const button = document.querySelector('.back-to-top') as HTMLElement;
    expect(button).toHaveAttribute('aria-hidden', 'true');
    expect(button.hasAttribute('inert')).toBe(true);
  });
});
