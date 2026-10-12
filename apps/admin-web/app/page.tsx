import { redirect } from 'next/navigation';

/**
 * The bare address has no screen of its own. Without this page `/` was a 404,
 * both for a signed-in operator and for one coming back from /login?next=%2F.
 * The middleware still sends a cookie-less visitor to /login first.
 */
export default function RootPage(): never {
  redirect('/dashboard');
}
