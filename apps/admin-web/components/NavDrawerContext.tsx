'use client';

import { createContext, useContext } from 'react';

export interface NavDrawer {
  /** Whether the phone-width drawer is open. Meaningless (always harmless) above 900 px, where the sidebar is static. */
  open: boolean;
  setOpen: (open: boolean) => void;
}

// A default instead of a throw: the sidebar and header are also rendered on their own (tests, other layouts), and
// there the drawer simply never opens.
const NavDrawerContext = createContext<NavDrawer>({ open: false, setOpen: () => {} });

export const NavDrawerProvider = NavDrawerContext.Provider;
export const useNavDrawer = () => useContext(NavDrawerContext);
