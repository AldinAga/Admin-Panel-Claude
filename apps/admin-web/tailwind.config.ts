import type { Config } from 'tailwindcss';
import plugin from 'tailwindcss/plugin';

const config: Config = {
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}'],
  darkMode: 'media',
  theme: {
    extend: {
      transitionTimingFunction: {
        // Named to match the CSS variables in app/globals.css. Tailwind's own
        // default 'ease' is a mild ease-in-out whose first frame barely moves.
        out: 'cubic-bezier(0.23, 1, 0.32, 1)',
        'in-out': 'cubic-bezier(0.77, 0, 0.175, 1)',
      },
      transitionDuration: {
        press: '120ms',
        fast: '160ms',
        panel: '220ms',
      },
      colors: {
        // Token-backed colours (globals.css). The older components used
        // `bg-background` / `bg-muted` / `bg-primary` without these existing, so
        // those classes generated nothing; they now resolve in both themes.
        // These are plain var() strings, so Tailwind cannot add an alpha channel: `bg-primary/20` generates NOTHING.
        // Do not use opacity modifiers on them (components/__tests__/colour-tokens.test.ts enforces it); use the CSS
        // tokens directly instead. The numbered primary scale below is real hex and is unaffected.
        background: 'var(--bg-1)',
        foreground: 'var(--text)',
        muted: 'var(--muted)',
        glass: 'var(--glass)',
        'glass-strong': 'var(--glass-strong)',
        ok: 'var(--ok)',
        warn: 'var(--warn)',
        danger: 'var(--danger)',
        primary: {
          // `primary` alone = the theme accent; the numbered scale below stays for existing classes.
          DEFAULT: 'var(--accent)',
          50: '#eaedfb',
          100: '#d6dcf7',
          200: '#aec2fe',
          300: '#8da0ec',
          400: '#6b7cd8',
          500: '#4456c5',
          600: '#3747b0',
          700: '#3446b4',
          800: '#27358a',
          900: '#1c2766',
          950: '#121a45',
        },
      },
    },
  },
  plugins: [
    // `hover-fine:` — hover styles for real pointers only; touch fires sticky hovers.
    plugin(({ addVariant }) => {
      addVariant('hover-fine', '@media (hover: hover) and (pointer: fine) { &:hover }');
    }),
  ],
};

export default config;
