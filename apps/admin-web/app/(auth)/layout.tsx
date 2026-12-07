import BackToTop from '@/components/BackToTop';

// Pages outside AppShell (login) get the owner-mandated button here; AppShell renders its own, so the two never meet.
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      {children}
      <BackToTop />
    </>
  );
}
