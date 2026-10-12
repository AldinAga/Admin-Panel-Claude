import DashboardSidebar from '@/components/DashboardSidebar';
import DashboardHeader from '@/components/DashboardHeader';

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative min-h-screen">
      <div className="mesh-bg" aria-hidden="true" />
      <DashboardSidebar />
      <DashboardHeader />
      <main className="relative z-10 min-h-[calc(100vh-4rem)] pl-16 pt-16 lg:pl-64">
        <div className="page-enter p-6 lg:p-8">{children}</div>
      </main>
    </div>
  );
}
