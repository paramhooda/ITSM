import { type ReactNode, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useAuthStore } from '@/stores/auth';
import { PORTAL_NAV } from './nav';
import { Sidebar, NotificationBell, UserMenu, MobileNav, BrandLogo } from './AppShell';
import { GradyWidget } from '@/components/grady/GradyWidget';
import { PageContextSync } from '@/components/grady/usePageContext';
import { useUiStore } from '@/stores/ui';
import { PortalBanners } from '@/components/portal/PortalBanners';
import { useQuery } from '@tanstack/react-query';
import { portalApi, pk } from '@/components/portal/api';
import { BriefingButton } from '@/components/briefings/BriefingButton';

export function PortalShell({ children }: { children: ReactNode }) {
  const can = useAuthStore((s) => s.can);
  const navigate = useNavigate();
  const toggleAssistant = useUiStore((s) => s.toggleAssistant);
  // The organisation's go-live state (`GET /portal/me`): while it is not live, the portal reads but does not write.
  const me = useQuery({ queryKey: pk.me, queryFn: portalApi.me, staleTime: 60_000 });
  const onboarding = me.data?.onboarding;
  const notLive = !!onboarding && !onboarding.live;
  const mutationsRefused = !!onboarding?.mutationsRefused;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        if (can('ai:use')) toggleAssistant();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleAssistant, can]);
  return (
    <div className="h-full flex bg-app">
      <Sidebar items={PORTAL_NAV} label="Customer Portal" />
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-14 flex items-center gap-2 px-4 md:px-6 border-b border-default bg-surface shrink-0">
          <BrandLogo className="md:hidden mr-1" />
          <div className="text-[13px] text-muted truncate">Managed services portal</div>
          <div className="flex-1" />
          {can('portal:tickets') && !mutationsRefused && (
            <button onClick={() => navigate('/portal/tickets/new')} aria-label="Raise a ticket" title="Raise a ticket" className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-navy-800 text-white text-[13px] font-medium whitespace-nowrap shrink-0 hover:bg-navy-700 shadow-[0_1px_2px_rgba(9,9,11,0.2)]">
              <Plus className="h-4 w-4" /><span className="hidden sm:inline">Raise a ticket</span>
            </button>
          )}
          {can('portal:access') && <BriefingButton audience="portal" />}
          <NotificationBell />
          <UserMenu />
        </header>
        <div className="flex-1 flex min-h-0">
          <main className="flex-1 overflow-y-auto">
            <div className="p-5 md:p-7 pb-20 md:pb-20 max-w-[1300px] mx-auto">
              {notLive && (
                <div className="rounded-xl border border-default bg-surface-2 text-muted px-4 py-3 text-[13px] mb-5" role="status" data-testid="portal-not-live">
                  <span className="font-medium text-default">Your organisation's portal is not live yet.</span>{' '}
                  {onboarding.status === 'prospect' ? 'Your account is a prospect with us; ' : 'Your account manager is completing the setup; '}
                  {mutationsRefused ? 'you can read the knowledge base and announcements, and raising tickets opens at go-live.' : 'you can already raise tickets, and your account manager has the rest in hand.'}
                </div>
              )}
              <PortalBanners />
              {children}
            </div>
          </main>
        </div>
        <MobileNav items={PORTAL_NAV} />
      </div>
      <PageContextSync />
      <GradyWidget />
    </div>
  );
}
