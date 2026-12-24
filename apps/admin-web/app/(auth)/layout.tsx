import BackToTop from '@/components/BackToTop';
import SiteFooter from '@/components/SiteFooter';

// Pages outside AppShell (login) get the owner-mandated button here; AppShell renders its own, so the two never meet.
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="auth-shell">
      {children}
      <SiteFooter />
      <BackToTop />
    </div>
  );
}
